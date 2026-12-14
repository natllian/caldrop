import { serve } from "@hono/node-server";
import app from "./index.js";

const port = Number(process.env.PORT ?? "3000");
const hostname = "0.0.0.0";

serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`CalDrop listening on http://${hostname}:${info.port} (webhook: POST /photon/webhook)`);
});
