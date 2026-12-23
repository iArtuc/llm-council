import { buildApp } from "./app.js";

const port = Number(process.env.PORT ?? 4000);
buildApp().listen({ port }).then(() => console.log(`council web on http://localhost:${port}`));
// Default SIGTERM/SIGHUP death skips "exit" handlers; exiting explicitly lets spawn.ts kill members.
process.once("SIGTERM", () => process.exit(143));
process.once("SIGHUP", () => process.exit(129));
