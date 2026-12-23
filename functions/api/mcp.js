import { authenticate } from '../utils/auth/authCore.js';
import { handleMcpRequest } from '../utils/mcp/protocol.js';
import { createMcpTools } from '../utils/mcp/tools.js';

const tools = createMcpTools();

export function onRequest(context) {
    return handleMcpRequest(context, tools, authenticate);
}
