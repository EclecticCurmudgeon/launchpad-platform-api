import { mkdirSync, writeFileSync } from "node:fs";
import { renderToolDocs } from "../src/mcp/toolDocs.js";
import { testConfig } from "../src/testing/config.js";

mkdirSync(new URL("../docs/", import.meta.url), { recursive: true });
writeFileSync(new URL("../docs/tools.md", import.meta.url), await renderToolDocs(testConfig()));
console.log("wrote docs/tools.md");
