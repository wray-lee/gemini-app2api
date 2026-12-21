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

  // 4. Usage guards (exit 2): -o - on TTY, -o - with --json, >4 references, missing prompt, bad aspect ratio
  {
    const ttyRes = await runCli(['image', '-o', '-', 'hi'], { cwd: dir, stdoutIsTTY: true });
    assert.equal(ttyRes.code, 2);
    assert.match(ttyRes.err, /TTY|terminal/i);

    const jsonDashRes = await runCli(['image', '-o', '-', '--json', 'hi'], { cwd: dir, stdoutIsTTY: false });
    assert.equal(jsonDashRes.code, 2);
    assert.equal(JSON.parse(jsonDashRes.err).code, 'CLI_USAGE');

    const tooManyRefs = await runCli(
      ['image', '-r', refPng, '-r', refPng, '-r', refPng, '-r', refPng, '-r', refPng, 'hi'],
      { cwd: dir },
    );
    assert.equal(tooManyRefs.code, 2);
    assert.match(tooManyRefs.err, /max 4/i);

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
      assert.equal(opts.images?.length, 1);
      assert.equal(opts.images[0].mimeType, 'application/pdf');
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

  // 3. Passing a binary file with NUL bytes to `-f` guides user to `-i` / `--pdf`
  const binPath = path.join(dir, 'binary.pdf');
  fs.writeFileSync(binPath, Buffer.concat([VALID_TEST_PDF, Buffer.from([0x00, 0x01])]));
  const binRes = await runCli(['ask', '-f', binPath, 'Read'], {
    cwd: dir,
    authManager,
    toolHandlers: handlers,
  });
  assert.equal(binRes.code, 1);
  assert.match(binRes.err, /--pdf/);

  // 4. Review P2-3: shared cumulative byteBudget rejects combined image+PDF preload early before reading oversized next file
  const tightBudget = handlers.createAttachmentByteBudget(VALID_TEST_PDF.length + 10);
  await handlers.loadLocalOrInlineDocumentPartsAsync([{ path: pdfPath }], { byteBudget: tightBudget });
  await assert.rejects(
    () => handlers.loadLocalOrInlineDocumentPartsAsync([{ path: pdfPath }], { byteBudget: tightBudget }),
    (err) => err?.code === 'IMAGES_TOO_LARGE' && err?.status === 413,
  );
});
