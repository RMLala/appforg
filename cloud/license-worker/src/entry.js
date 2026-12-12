import licenseWorker from "./index.js";
import { handleWorkspace } from "./workspace.js";

export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    const workspaceResponse = await handleWorkspace(request, env, url);
    if (workspaceResponse) return workspaceResponse;
    return licenseWorker.fetch(request, env, context);
  }
};
