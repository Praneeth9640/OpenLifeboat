import { loadEnv, logger } from "@openlifeboat/observability";
loadEnv();
import { buildApp } from "./app.js";

const host = process.env.API_HOST ?? "0.0.0.0";
const port = Number(process.env.API_PORT ?? 3001);

const app = await buildApp();
await app.listen({ host, port });
logger.info("OpenLifeboat API listening", { host, port });
