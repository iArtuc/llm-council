/** Pure artifact precedence: file content wins; else non-empty stdin; else none. */
export function resolveArtifact(opts: { fileContent?: string; stdinContent?: string }): string | undefined {
  if (typeof opts.fileContent === "string" && opts.fileContent.length > 0) return opts.fileContent;
  if (typeof opts.stdinContent === "string" && opts.stdinContent.trim().length > 0) return opts.stdinContent;
  return undefined;
}

/** Throws if the artifact exceeds the character limit. */
export function validateArtifactSize(artifact: string, max: number): void {
  if (artifact.length > max) {
    throw new Error(`artifact is ${artifact.length} chars; limit is ${max}`);
  }
}
