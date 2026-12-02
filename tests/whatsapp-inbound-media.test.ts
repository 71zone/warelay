import { createMediaStore, MAX_MEDIA_BYTES } from '../src/infrastructure/media.js';
test('a view-once photo and an image sent as a document are unwrapped and forwarded', async () => {
  await withInbound(async () => PHOTO, async h => {
    await h.emit(message('ONCE', { viewOnceMessage: { message: { imageMessage: { caption: 'secret', mimetype: 'image/jpeg' } } } }));
    await h.emit(message('DOC', { documentMessage: { caption: 'as file', mimetype: 'image/heic', fileName: 'x.heic' } }));
    await h.emit(message('PDF', { documentMessage: { mimetype: 'application/pdf', fileName: 'x.pdf' } }));
    assert.deepEqual(h.received.map(m => [m.id, m.text, m.attachments[0]?.fileName, m.attachments[0]?.mimeType]), [
      ['ONCE', 'secret', 'ONCE.jpg', 'image/jpeg'],
      ['DOC', 'as file', 'DOC.heic', 'image/heic'],
    ]);
    assert.deepEqual(h.downloads, ['ONCE', 'DOC']);
  });
});

test('an image whose declared size exceeds the media limit is skipped with a log line and never downloaded', async () => {
  await withInbound(async () => PHOTO, async h => {
    await h.emit(message('BIG', { imageMessage: { caption: 'huge', mimetype: 'image/jpeg', fileLength: MAX_MEDIA_BYTES + 1 } }));
    assert.deepEqual(h.received, []);
    assert.deepEqual(h.downloads, []);
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0] ?? '', /Skipped a photo from Push/);
  });
});

test('text stays text-only, other media stays ignored, and own or historical photos are not downloaded', async () => {
  await withInbound(async () => PHOTO, async h => {
    await h.emit(
      message('TXT', { conversation: 'hello' }),
      message('VID', { videoMessage: { mimetype: 'video/mp4' } }),
      message('AUD', { audioMessage: { mimetype: 'audio/ogg', ptt: true } }),
      message('STK', { stickerMessage: { mimetype: 'image/webp' } }),
      message('OWN', { imageMessage: { mimetype: 'image/jpeg' } }, { fromMe: true }),
      message('OLD', { imageMessage: { mimetype: 'image/jpeg' } }, { messageTimestamp: STARTED - 1000 }),
    );
    assert.deepEqual(h.received.map(m => [m.id, m.text, m.attachments]), [['TXT', 'hello', []]]);
    assert.deepEqual(h.downloads, []);
    assert.deepEqual(h.logs, ['WhatsApp delivered 6 message(s).']);
  });
});