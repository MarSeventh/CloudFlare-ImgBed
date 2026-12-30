import assert from 'node:assert/strict';
import { loadFunction } from './helpers/loadFunction.js';

describe('Discord API runtime compatibility', () => {
    it('uses a Workers-compatible redirect mode for upload and message reads', async () => {
        const requests = [];
        const { DiscordAPI } = await loadFunction('functions/utils/storage/discordAPI.js', {}, {
            fetch: async (url, options) => {
                requests.push({ url, options });
                if (options.method === 'POST') {
                    return Response.json({
                        id: 'message-1',
                        attachments: [{
                            id: 'attachment-1', filename: 'probe.png', size: 1,
                            content_type: 'image/png', url: 'https://cdn.discordapp.com/attachments/1/probe.png?ex=1',
                        }],
                    });
                }
                return Response.json({
                    id: 'message-1',
                    attachments: [{ url: 'https://cdn.discordapp.com/attachments/1/probe.png?ex=1' }],
                });
            },
        });
        const api = new DiscordAPI('token');
        const upload = await api.sendFile(new Blob(['x']), 'channel-1', 'probe.png');
        assert.equal(upload.id, 'message-1');
        assert.equal(await api.getFileURL('channel-1', 'message-1'), 'https://cdn.discordapp.com/attachments/1/probe.png?ex=1');
        assert.deepEqual(requests.map(({ options }) => options.redirect), ['manual', 'manual']);
    });

    it('keeps proxy routing while using manual redirects', async () => {
        let request;
        const { DiscordAPI } = await loadFunction('functions/utils/storage/discordAPI.js', {}, {
            fetch: async (url, options) => {
                request = { url, options };
                return Response.json({ id: 'message-1', attachments: [] });
            },
        });
        const api = new DiscordAPI('token', 'discord-proxy.example');
        assert.equal(await api.getFileURL('channel-1', 'message-1'), null);
        assert.equal(request.url, 'https://discord-proxy.example/api/v10/channels/channel-1/messages/message-1');
        assert.equal(request.options.redirect, 'manual');
    });

    it('does not follow a redirect returned by the Discord API', async () => {
        let request;
        const { DiscordAPI } = await loadFunction('functions/utils/storage/discordAPI.js', {}, {
            fetch: async (url, options) => {
                request = { url, options };
                return Response.redirect('https://discord.com/login', 302);
            },
        });
        const api = new DiscordAPI('token');
        assert.equal(await api.getMessage('channel-1', 'message-1', 0), null);
        assert.equal(request.options.redirect, 'manual');
    });
});
