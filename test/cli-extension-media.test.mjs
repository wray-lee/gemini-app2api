import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FAKE_TEST_JPEG,
  ONE_PIXEL_PNG,
  VALID_TEST_PDF,
  installIsolatedCliHome,
  makeDirectAuth,
  makeDirectHandlers,
  makeNativeFrame,
  makeNativeTurn,
  makeTempDir,
  runCli,
} from './helpers/cli-extension-helpers.mjs';

installIsolatedCliHome();

test('CLI image generates & edits images (default cwd, -o create-only, -o - raw bytes, -r references, --json, stdin, and usage guards)', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-image-');
  const refPng = path.join(dir, 'ref.png');
  fs.writeFileSync(refPng, ONE_PIXEL_PNG);

  const calls = [];
  const makeImageHandlers = () => ({
    async runGeminiGenerateImage(args, opts) {
      calls.push({ args, opts });
      return {
        data: FAKE_TEST_JPEG,
        mimeType: 'image/jpeg',
        width: 1024,
        height: 576,
        model: args.model || 'nano-banana',
        attribution: 'Generated test image',
      };
    },
    formatError: (e) => e.message,
  });

  // 1. -o <path> with -r reference image, -a 16:9, -m gemini-neon, --json
  {
    const outPath = path.join(dir, 'out-1.jpg');
    const res = await runCli(
      ['image', '-r', refPng, '-a', '16:9', '-m', 'gemini-neon', '-o', outPath, '--json', 'Make it watercolor'],
      { cwd: dir, toolHandlers: makeImageHandlers() },
    );
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(fs.readFileSync(outPath), FAKE_TEST_JPEG);
    const parsed = JSON.parse(res.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.path, outPath);
    assert.equal(parsed.mimeType, 'image/jpeg');
    assert.equal(parsed.bytes, FAKE_TEST_JPEG.length);
    assert.equal(parsed.width, 1024);
    assert.equal(parsed.height, 576);
    assert.equal(parsed.model, 'gemini-neon');
    assert.equal(calls.at(-1).args.prompt, 'Make it watercolor');
    assert.equal(calls.at(-1).args.aspect_ratio, '16:9');
    assert.deepEqual(calls.at(-1).args.images, [{ path: path.resolve(dir, refPng) }]);

    // Existing file at -o refuses overwrite BEFORE calling runGeminiGenerateImage (0 wasted quota)
    const callsBeforeExisting = calls.length;
    const res2 = await runCli(['image', '-o', outPath, 'Second try'], {
      cwd: dir,
      toolHandlers: makeImageHandlers(),
    });
    assert.equal(res2.code, 1);
    assert.match(res2.err, /Refusing to overwrite existing file/i);
    assert.equal(calls.length, callsBeforeExisting, 'Existing -o must fail before invoking image generation');
  }

  // 2. Default output (no -o) saves create-only in cwd and prints saved file path to stdout
  {
    const res = await runCli(['image'], {
      cwd: dir,
      stdinText: 'A geometric compass from stdin\n',
      stdinIsTTY: false,
      toolHandlers: makeImageHandlers(),
    });
    assert.equal(res.code, 0, res.err);
    const savedPath = res.out.trim();
    assert.equal(path.dirname(savedPath), dir);
    assert.match(path.basename(savedPath), /^gemini-image-.*\.jpg$/);
    assert.deepEqual(fs.readFileSync(savedPath), FAKE_TEST_JPEG);
    assert.equal(calls.at(-1).args.prompt, 'A geometric compass from stdin');
  }

  // 3. -o - writes raw binary image bytes directly to stdout
  {
    const res = await runCli(['image', '-o', '-', 'Raw bytes test'], {
      cwd: dir,
      stdoutIsTTY: false,
      toolHandlers: makeImageHandlers(),
    });
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(res.outBuf, FAKE_TEST_JPEG);
  }

  // 4. Usage guards (exit 2): -o - on TTY, -o - with --json, >10 references, missing prompt, bad aspect ratio
  {
    const ttyRes = await runCli(['image', '-o', '-', 'hi'], { cwd: dir, stdoutIsTTY: true });
    assert.equal(ttyRes.code, 2);
    assert.match(ttyRes.err, /TTY|terminal/i);

    const jsonDashRes = await runCli(['image', '-o', '-', '--json', 'hi'], { cwd: dir, stdoutIsTTY: false });
    assert.equal(jsonDashRes.code, 2);
    assert.equal(JSON.parse(jsonDashRes.err).code, 'CLI_USAGE');

    const tooManyRefs = await runCli(
      ['image', ...Array.from({ length: 11 }, () => ['-r', refPng]).flat(), 'hi'],
      { cwd: dir },
    );
    assert.equal(tooManyRefs.code, 2);
    assert.match(tooManyRefs.err, /max 10/i);

    const badAr = await runCli(['image', '-a', '99:1', 'hi'], { cwd: dir });
    assert.equal(badAr.code, 2);
    assert.match(badAr.err, /aspect/i);

    const noPrompt = await runCli(['image'], { cwd: dir });
    assert.equal(noPrompt.code, 2);
    assert.match(noPrompt.err, /prompt is required/i);
  }
});

test('CLI ask --pdf and standalone MCP ask_gemini documents load local PDFs safely, refuse symlinks, and guide binary -f to --pdf', async (t) => {
  const dir = makeTempDir(t, 'cli-pdf-test-');
  const pdfPath = path.join(dir, 'sample.pdf');
  fs.writeFileSync(pdfPath, VALID_TEST_PDF);
  const symPath = path.join(dir, 'link.pdf');
  fs.symlinkSync(pdfPath, symPath);

  const uploaded = [];
  const seenTurns = [];
  const authManager = makeDirectAuth({
    refresh: 'r-pdf',
    access: 'tok-pdf',
    expiresInMs: 60_000,
    subscriptionRpc: 'GetUserStatus',
  });
  const handlers = makeDirectHandlers({
    authManager,
    uploadImages: async (_tok, items) => {
      uploaded.push(...items.map((i) => ({ mimeType: i.mimeType, bytes: i.data.length })));
      return items.map((i, idx) => ({ blobId: `cli-pdf-blob-${idx}`, mimeType: i.mimeType }));
    },
    openTurn: (_tok, opts) => {
      assert.ok(Array.isArray(opts.images) && opts.images.length >= 1);
      seenTurns.push(opts.images.map((i) => i.mimeType));
      return makeNativeTurn([
        { type: 'frame', bytes: makeNativeFrame('PDF summary complete.', { responseId: 'resp-pdf-1' }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);
    },
  });

  // 1. CLI `gemini-app ask --pdf sample.pdf` uploads application/pdf and succeeds
  const res = await runCli(['ask', '--no-stream', '--pdf', pdfPath, 'Summarize this PDF'], {
    cwd: dir,
    authManager,
    toolHandlers: handlers,
  });
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /PDF summary complete/);
  assert.deepEqual(uploaded, [{ mimeType: 'application/pdf', bytes: VALID_TEST_PDF.length }]);

  // 2. Standalone MCP `ask_gemini` with symlink path refuses symlink
  const symRes = await handlers.callTool('ask_gemini', {
    prompt: 'Read symlinked PDF',
    documents: [{ path: symPath }],
  });
  assert.equal(symRes.isError, true);
  assert.match(symRes.content[0].text, /symlink|not found/i);

  // 3. `-f` natively routes PDF & Office (.xlsx) via unified files, classifies .m4a as audio/mp4 (not video/mp4), and rejects unknown binaries & .zip cleanly
  const fakeXlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(24), Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);
  const xlsxPath = path.join(dir, 'sheet.xlsx');
  fs.writeFileSync(xlsxPath, fakeXlsx);
  uploaded.length = 0;
  const xlsxRes = await runCli(['ask', '-f', xlsxPath, '-f', pdfPath, 'Read both'], {
    cwd: dir,
    authManager,
    toolHandlers: handlers,
  });
  assert.equal(xlsxRes.code, 0, xlsxRes.err);
  assert.deepEqual(seenTurns.at(-1), [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/pdf',
  ]);
  assert.deepEqual(uploaded.map((u) => u.mimeType), [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ]);

  // .m4a (ftyp M4A ) classifies as audio/mp4 (input_audio), not video/mp4
  const m4aBuf = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypM4A ', 'latin1'), Buffer.alloc(16)]);
  const m4aPath = path.join(dir, 'clip.m4a');
  fs.writeFileSync(m4aPath, m4aBuf);
  const m4aParts = await handlers.loadLocalOrInlineFilePartsAsync([{ path: m4aPath }]);
  assert.equal(m4aParts[0].type, 'input_audio');
  assert.equal(m4aParts[0].input_audio.format, 'm4a');

  // Unknown binary and .zip fail cleanly
  const binPath = path.join(dir, 'binary.bin');
  fs.writeFileSync(binPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x03]));
  const binRes = await runCli(['ask', '-f', binPath, 'Read'], { cwd: dir, authManager, toolHandlers: handlers });
  assert.equal(binRes.code, 1);
  assert.match(binRes.err, /Unsupported binary file format/i);

  const zipPath = path.join(dir, 'archive.zip');
  fs.writeFileSync(zipPath, fakeXlsx);
  const zipRes = await runCli(['ask', '-f', zipPath, 'Read'], { cwd: dir, authManager, toolHandlers: handlers });
  assert.equal(zipRes.code, 1);
  assert.match(zipRes.err, /ZIP archives are not unpacked/i);

  // 4. Review P2-3: shared cumulative byteBudget rejects combined image+PDF preload early before reading oversized next file
  const tightBudget = handlers.createAttachmentByteBudget(VALID_TEST_PDF.length + 10);
  await handlers.loadLocalOrInlineDocumentPartsAsync([{ path: pdfPath }], { byteBudget: tightBudget });
  await assert.rejects(
    () => handlers.loadLocalOrInlineDocumentPartsAsync([{ path: pdfPath }], { byteBudget: tightBudget }),
    (err) => err?.code === 'IMAGES_TOO_LARGE' && err?.status === 413,
  );
});
