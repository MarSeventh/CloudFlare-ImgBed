import { handleImageRequest } from '../../../utils/ai/preview.js';

export function onRequest(context) {
    return handleImageRequest(context, 'image.tags');
}
