import { createRequestHandler } from "../server.js";

export const config = {
  maxDuration: 300
};

const handler = createRequestHandler();

export default async function vercelHandler(req, res) {
  return handler(req, res);
}
