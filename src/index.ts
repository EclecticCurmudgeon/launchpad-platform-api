import "dotenv/config";
import { loadConfig } from "./config.js";
import { createApp } from "./http/app.js";
import { log } from "./util/log.js";

const config = loadConfig();
const app = createApp(config);

app.listen(config.PORT, () => {
  log.info("launchpad-platform-api listening", { port: config.PORT });
  log.info("MCP endpoint: POST/GET /mcp (Entra ID bearer token required)");
});
