import { defaultAIConfig, getAIConfig, prepareAIConfig } from '../../../utils/ai/config.js';
import { createAIContext } from '../../../utils/ai/index.js';
import { json, readJSON, errorResponse } from '../../../utils/apiResponse.js';

export async function onRequestPost({ request, env }) {
    try {
        const { provider } = await readJSON(request);
        const draft = { ...defaultAIConfig(), providers: [provider] };
        const config = await prepareAIConfig(draft, await getAIConfig(env), env, true);
        const models = await createAIContext(env, { config }).listModels(provider.id, request.signal);
        return json({ models });
    } catch (error) { return errorResponse(error); }
}
