function chatRequest({ model, prompt, image, execution }) {
    const content = image ? [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: image, detail: 'low' } }
    ] : prompt;
    const body = {
        model,
        messages: [{ role: 'user', content }],
        max_tokens: execution.maxOutputTokens
    };
    if (image && execution.structuredOutput === 'json') body.response_format = { type: 'json_object' };
    return body;
}

function responsesRequest({ model, prompt, image, execution }) {
    const content = [{ type: 'input_text', text: prompt }];
    if (image) content.push({ type: 'input_image', image_url: image, detail: 'low' });
    const body = {
        model,
        input: [{ role: 'user', content }],
        max_output_tokens: execution.maxOutputTokens,
        store: false
    };
    if (image && execution.structuredOutput === 'json') body.text = { format: { type: 'json_object' } };
    return body;
}

function anthropicRequest({ model, prompt, image, execution }) {
    const content = [];
    if (image) {
        const separator = image.indexOf(',');
        content.push({
            type: 'image',
            source: { type: 'base64', media_type: image.slice(5, image.indexOf(';')), data: image.slice(separator + 1) }
        });
    }
    content.push({ type: 'text', text: prompt });
    const body = {
        model,
        messages: [{ role: 'user', content }],
        max_tokens: execution.maxOutputTokens
    };
    if (image && execution.structuredOutput === 'json') {
        body.output_config = { format: {
            type: 'json_schema',
            schema: {
                type: 'object',
                properties: { tags: { type: 'array', items: { type: 'string' } } },
                required: ['tags'],
                additionalProperties: false
            }
        } };
    }
    return body;
}

function bearer(apiKey) {
    return { Authorization: `Bearer ${apiKey}` };
}

export const protocols = {
    'openai-compatible': {
        path: '/chat/completions',
        headers: bearer,
        request: chatRequest,
        text(value) {
            const choice = value?.choices?.[0];
            if (choice?.finish_reason !== 'length') return choice?.message?.content;
        }
    },
    'openai-responses': {
        path: '/responses',
        headers: bearer,
        request: responsesRequest,
        text(value) {
            if (value?.status && value.status !== 'completed') return;
            if (!Array.isArray(value?.output)) return;
            return value.output.filter(item => item?.type === 'message' && Array.isArray(item.content))
                .flatMap(item => item.content).filter(block => block?.type === 'output_text')
                .map(block => block.text).join('');
        }
    },
    anthropic: {
        path: '/messages',
        headers: apiKey => ({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }),
        request: anthropicRequest,
        text(value) {
            if (['max_tokens', 'refusal'].includes(value?.stop_reason) || !Array.isArray(value?.content)) return;
            return value.content.filter(block => block?.type === 'text').map(block => block.text).join('');
        }
    }
};
