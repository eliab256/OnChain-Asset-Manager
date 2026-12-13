// Writes apps/api/openapi.json from the route definitions (npm run openapi). The file is committed: the front-end
// client is generated from it (phase 6), and check-openapi.sh fails when it is out of date.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildOpenApiDocument } from "../src/openapi.js";
import { apiRoutes } from "../src/routes/index.js";

const target = fileURLToPath(new URL("../openapi.json", import.meta.url));
writeFileSync(target, `${JSON.stringify(buildOpenApiDocument(apiRoutes), null, 2)}\n`);
