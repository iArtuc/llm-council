/**
 * Terminal output sanitizer for CLI stdout.
 *
 * Some CLIs (notably `ollama run`) redraw the current line with cursor-control
 * escape sequences even when piped — e.g. they print "detai", then emit
 * `\x1b[5D` (move cursor back 5) + `\x1b[K` (erase to end of line), then reprint
 * "details" to fix a word-wrap. Naively decoding stdout leaves corrupted text
 * ("detaidetails") that also breaks JSON ranking extraction.
 *
 * This renderer maintains a single line buffer + cursor and actually APPLIES the
 * common cursor moves, then emits clean, committed lines. Unknown escape
 * sequences (other CSI, OSC) are stripped. Output is line-buffered: a line is
 * emitted once a newline commits it; `flush()` returns the final partial line.
 *
 * Escape sequences may be split across chunks, so an incomplete trailing escape
 * is carried to the next `push()`.
 */
export function makeLineRenderer() {
  let line = "";
  let cursor = 0;
  let carry = ""; // incomplete trailing escape sequence held for the next chunk
  let out = "";

  const commitChar = (ch: string) => {
    if (cursor < line.length) {
      line = line.slice(0, cursor) + ch + line.slice(cursor + 1);
    } else {
      line += ch;
    }
    cursor++;
  };

  const process = (text: string) => {
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\x1b") {
        // Try to match a CSI sequence: ESC [ params intermediate final
        const m = /^\x1b\[([0-9;?:]*)([ -/]*)([@-~])/.exec(text.slice(i));
        if (m) {
          const n = parseInt(m[1], 10);
          const final = m[3];
          if (final === "K") {
            line = line.slice(0, cursor); // erase to end of line
          } else if (final === "D") {
            cursor = Math.max(0, cursor - (isNaN(n) ? 1 : n));
          } else if (final === "C") {
            cursor = Math.min(line.length, cursor + (isNaN(n) ? 1 : n));
          } else if (final === "G") {
            cursor = isNaN(n) ? 0 : Math.max(0, n - 1); // column (1-based)
          }
          // any other CSI final byte: strip (no-op)
          i += m[0].length;
          continue;
        }
        // Try OSC: ESC ] ... (BEL | ESC \)
        const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(text.slice(i));
        if (osc) {
          i += osc[0].length;
          continue;
        }
        // Incomplete escape at end of chunk — carry it
        carry = text.slice(i);
        return;
      }
      if (ch === "\n") {
        out += line + "\n";
        line = "";
        cursor = 0;
        i++;
        continue;
      }
      if (ch === "\r") {
        cursor = 0;
        i++;
        continue;
      }
      if (ch === "\b") {
        cursor = Math.max(0, cursor - 1);
        i++;
        continue;
      }
      // Drop other C0 control chars (keep \t)
      if (ch < " " && ch !== "\t") {
        i++;
        continue;
      }
      commitChar(ch);
      i++;
    }
  };

  return {
    /** Feed a chunk; returns any newly committed (clean) text. */
    push(chunk: string): string {
      out = "";
      const input = carry + chunk;
      carry = ""; // consumed; process() may set a fresh carry for a split escape
      process(input);
      const emitted = out;
      out = "";
      return emitted;
    },
    /** Call when the stream ends; returns the final partial line. */
    flush(): string {
      // Render any leftover carry as literal text minus a lone trailing ESC.
      if (carry && carry !== "\x1b") process(carry.replace(/\x1b$/, ""));
      carry = "";
      const tail = line;
      line = "";
      cursor = 0;
      return out + tail;
    },
  };
}

/** Strip ANSI/control noise from a short string (used for stderr diagnostics). */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\[[0-9;?:]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}
