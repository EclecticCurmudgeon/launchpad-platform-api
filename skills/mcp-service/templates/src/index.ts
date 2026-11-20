import { loadConfig } from "./config.js";
import { createApp } from "./http/app.js";
import { log } from "./log.js";

const config = loadConfig();
createApp(config).listen(config.PORT, () => log.info("listening", { port: config.PORT }));
