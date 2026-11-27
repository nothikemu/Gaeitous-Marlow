import { log } from "../logger.ts";
import { errorText } from "../redact.ts";
import { startDaemon } from "./server.ts";

process.on("unhandledRejection", (error) => log("error", "unhandled rejection", { error: errorText(error) }));

try {
  const daemon = await startDaemon();
  console.log(`Daemon listening on 127.0.0.1:${daemon.port}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => void daemon.close().then(() => process.exit(0)));
  }
} catch (error) {
  log("error", "daemon failed to start", { error: errorText(error) });
  console.error(errorText(error));
  process.exit(1);
}
