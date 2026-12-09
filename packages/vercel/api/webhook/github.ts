import { githubWebhook } from "../../src/index.js";

// POST /api/webhook/github (GitHub Releases webhook -> releases module)
export default { fetch: githubWebhook };
