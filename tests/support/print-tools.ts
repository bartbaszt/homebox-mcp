import { parseToolProfile } from "../../src/tool-catalog.js";
import { surface } from "./tool-list.js";

// Prints the tools/list result of one profile for `npm run score:tdqs`. No Homebox is needed.
const { tools } = await surface({ toolProfile: parseToolProfile(process.env.HOMEBOX_MCP_TOOL_PROFILE || "standard") });
console.log(JSON.stringify({ tools }));
