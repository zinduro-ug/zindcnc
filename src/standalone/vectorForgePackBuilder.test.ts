import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { SAMPLE_FIXTURES } from '../engine/samples';
import { vectorizeCncRaster } from '../engine/vectorizer';
import {
  buildVectorForgePackData,
  generateVectorForgeFullPack,
  generateVectorForgePdfBytes,
  VectorForgePackSpecs,
} from './vectorForgePackBuilder';

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeMinimalPng(width = 8, height = 8): Uint8Array {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const makeChunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3), 255);
  for (let y = 0; y < height; y++) raw[y * (1 + width * 3)] = 0;
  const idat = deflateSync(raw);
  return new Uint8Array(
    Buffer.concat([
      signature,
      makeChunk('IHDR', ihdr),
      makeChunk('IDAT', idat),
      makeChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

const DEFAULT_SPECS: VectorForgePackSpecs = {
  partTitle: 'Mounting Bracket Ref',
  drawingNumber: 'VF-1042',
  material: '6061-T6 Aluminum',
  thicknessMm: 6.0,
  finish: 'As Machined / Deburred',
  tolerances: 'ISO 2768-mK (+/-0.10 mm)',
  preset: 'laser',
  kerfMm: 0.2,
  minBridgeMm: 1.0,
  minHoleMm: 0.8,
  customNotes: 'Inspect datum pin holes before cutting.',
};

test('buildVectorForgePackData summarizes VectorForge trace directly without TechDraw ortho', () => {
  const fixture = SAMPLE_FIXTURES[0];
  const result = vectorizeCncRaster(fixture.buildBuffer(), 120, 'auto');
  const packData = buildVectorForgePackData({
    sourceName: fixture.name,
    result,
    specs: DEFAULT_SPECS,
  });

  assert.equal(packData.titleBlock.drawing_number, 'VF-1042');
  assert.equal(packData.dimensions.overall_width, Number(result.widthMm.toFixed(2)));
  assert.equal(packData.dimensions.thickness, 6.0);
  assert.ok(packData.readmeTxt.includes('MOUNTING BRACKET REF'));
  assert.ok(packData.readmeTxt.includes('6061-T6 Aluminum'));
  assert.ok(packData.readmeTxt.includes('Inspect datum pin holes before cutting.'));
  assert.equal(packData.specsPayload.reference_mode, 'direct_uploaded_image');
});

test('generateVectorForgePdfBytes and generateVectorForgeFullPack embed uploaded ref PNG and bundle SVG/DXF/PDF/Summary/JSON', async () => {
  const fixture = SAMPLE_FIXTURES[0];
  const result = vectorizeCncRaster(fixture.buildBuffer(), 120, 'auto');
  const pngBytes = makeMinimalPng(16, 12);

  const pdfOut = await generateVectorForgePdfBytes({
    sourceName: fixture.name,
    result,
    specs: DEFAULT_SPECS,
    referencePngBytes: pngBytes,
  });
  assert.equal(Buffer.from(pdfOut.pdfBytes.slice(0, 5)).toString('ascii'), '%PDF-');

  const fullPack = await generateVectorForgeFullPack({
    sourceName: fixture.name,
    result,
    specs: DEFAULT_SPECS,
    referencePngBytes: pngBytes,
    exportView: 'active',
    dualViewMode: 'centerline',
  });

  const zipBuffer = Buffer.from(await fullPack.zipBlob.arrayBuffer());
  const zip = await JSZip.loadAsync(zipBuffer);
  const files = Object.keys(zip.files);

  assert.ok(files.some((f) => f.endsWith('-drawing.svg')), 'primary SVG included in pack');
  assert.ok(files.some((f) => f.endsWith('-drawing.dxf')), 'primary DXF included in pack');
  assert.ok(files.some((f) => f.endsWith('-documentation.pdf')), '2-sheet PDF included in pack');
  assert.ok(files.some((f) => f.endsWith('-specs.json')), 'specs.json included in pack');
  assert.ok(files.includes('README-MACHINIST.txt'), 'Machinist summary included in pack');

  if (result.dualView?.available) {
    assert.ok(files.some((f) => f.endsWith('-centerline.svg')));
    assert.ok(files.some((f) => f.endsWith('-centerline.dxf')));
    assert.ok(files.some((f) => f.endsWith('-contour.svg')));
    assert.ok(files.some((f) => f.endsWith('-contour.dxf')));
  }
});
