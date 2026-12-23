import { main } from "./main.js";
import { exitWhenDone } from "./cli-process.js";

exitWhenDone(main(process.argv.slice(2)));
