import { handleImageRequest } from '../../../utils/ai/preview.js';

export function onRequest(context) {
    const feature = new URL(context.request.url).searchParams.get('feature');
    const capability = ['description', 'ocr'].includes(feature) ? `image.${feature}` : null;
    return handleImageRequest(context, capability);
}
