import { moveBatch } from '../move/[[path]].js';

export async function onRequest(context) {
    if (context.request.method !== 'POST') {
        return Response.json({ success: false, error: 'Method not allowed' }, { status: 405 });
    }
    try {
        const payload = await context.request.json();
        return Response.json(await moveBatch(context, payload));
    } catch (error) {
        return Response.json({ success: false, error: error.message }, { status: 400 });
    }
}
