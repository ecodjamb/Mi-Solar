import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractWaterBill, reconcileWaterBill, validateWaterBillDocuments } from '../server/waterBillAi.js';
import { calculateWaterProjection, classifyWaterConsumption, deleteWaterReading, listWaterBills, normalizeWaterReadingM3, waterPeriodFromBill } from '../server/waterCosts.js';

const waterUi = readFileSync(new URL('../src/components/WaterCostsPage.tsx', import.meta.url), 'utf8');
const waterApi = readFileSync(new URL('../api/index.js', import.meta.url), 'utf8');
assert.doesNotMatch(waterUi, /Confirmar cierre|Nuevo contador|water-meter\/extract|importBillAutomatically/);
const readBillUi = waterUi.slice(waterUi.indexOf('async function readBill()'), waterUi.indexOf('async function saveBill()'));
assert.match(readBillUi, /water-bills\/extract/);
assert.match(readBillUi, /setBillDraft/);
assert.doesNotMatch(readBillUi, /saveBill\(|setBillImages\(|setBillOpen\(/);
assert.match(waterUi, /onClick=\{\(\) => void readBill\(\)\}/);
assert.match(waterApi, /waterBillExtract\[1\][\s\S]*?await extractWaterBill\(parseBody\(req\)\.images\)/);
assert.match(waterUi, /Editar lectura/);
assert.match(waterUi, /Borrar lectura/);
assert.equal((waterUi.match(/\{readingActions\(reading\)\}/g) || []).length, 2, 'Usar las mismas acciones en lecturas vigentes y archivadas.');
const waterStyles = readFileSync(new URL('../src/styles/water-v824.css', import.meta.url), 'utf8');
assert.match(waterStyles, /article > \.water-reading-content\s*\{[^}]*grid-row:\s*1/);
assert.match(waterStyles, /article > \.water-reading-actions\s*\{[^}]*grid-column:\s*1 \/ -1;[^}]*grid-row:\s*2/);
assert.match(waterStyles, /\.water-reading-actions\s*\{[^}]*flex-wrap:\s*wrap/);
assert.match(waterStyles, /\.water-reading-actions > button,[^{]*\{[^}]*min-height:\s*44px/);
assert.match(waterUi, /Eliminar cuenta/);
assert.doesNotMatch(waterApi, /water-periods\\\/close|closeWaterPeriod/);
assert.doesNotMatch(waterUi, /Proyección por historial/, 'Aguas no debe mostrar una proyección histórica duplicada.');
assert.match(waterUi, /projection\.consumedM3 \* \(settingsDraft\?\.unitServiceRateClp \|\| projection\.unitServiceRateClp\)/, 'El consumo a la fecha debe incluir el valor editable del m³.');
assert.match(waterUi, /Valor del metro cúbico de agua/, 'Aguas debe mostrar una celda editable para el valor del m³.');
assert.match(waterUi, /projection\.readingProjectedM3 \* \(settingsDraft\?\.unitServiceRateClp \|\| projection\.unitServiceRateClp\)/, 'La proyección por lecturas debe usar el valor editable del m³.');

const bill = reconcileWaterBill({
  periodStart: '2026-08-07', periodEnd: '2026-08-11', amountClp: 784570,
  subtotalServiceClp: 698599, otherChargesClp: 85801, discountsClp: 8,
  chargeItems: [{ label: 'CONVENIO PAGO SERVICIO (11/12)', amountClp: 85801, category: 'agreement' }],
  warnings: ['LECTURA ANTERIOR 07-ENE-2026 y LECTURA ACTUAL 11-AGO-2026.']
});

assert.equal(bill.periodStart, '2026-01-07');
assert.equal(bill.periodEnd, '2026-08-11');
assert.equal(bill.otherChargesClp, 85979);
assert.equal(bill.chargeItems[0].amountClp, 85979);
assert.equal(bill.readingStatus, 'estimated');

const verified = classifyWaterConsumption({
  periodStart: '2026-07-11', periodEnd: '2026-08-11', previousReadingM3: 7400,
  currentReadingM3: 7876, readingDifferenceM3: 476, deductibleM3: 19, billedM3: 457
});
assert.equal(verified.status, 'actual');
assert.equal(verified.method, 'actual-readings-verified');

const reconciled = classifyWaterConsumption({
  periodStart: '2026-01-07', periodEnd: '2026-08-11', previousReadingM3: 6797,
  currentReadingM3: 7876, readingDifferenceM3: 1079, deductibleM3: 622, billedM3: 457
});
assert.equal(reconciled.status, 'actual');

const estimated = classifyWaterConsumption({
  periodStart: '2026-07-11', periodEnd: '2026-08-11', billedM3: 42, readingStatus: 'actual'
});
assert.equal(estimated.status, 'estimated');

const aiMissingDates = classifyWaterConsumption({
  periodStart: '2026-07-11', periodEnd: '2026-08-11', previousReadingM3: 10, currentReadingM3: 20
}, { extracted: { periodStart: null, periodEnd: null, previousReadingM3: 10, currentReadingM3: 20 } });
assert.equal(aiMissingDates.status, 'estimated');

const missingReadings = reconcileWaterBill({
  periodStart: '2026-07-11', periodEnd: '2026-08-11', previousReadingM3: null,
  currentReadingM3: null, warnings: [], chargeItems: []
});
assert.equal(missingReadings.readingStatus, 'estimated');

const inferredReading = reconcileWaterBill({
  periodStart: '2026-05-11', periodEnd: '2026-06-10', previousReadingM3: 4280,
  currentReadingM3: 4382, readingDifferenceM3: 102, previousReadingVisible: false,
  currentReadingVisible: true, previousReadingDateVisible: true, currentReadingDateVisible: true,
  readingStatus: 'actual', consumptionIsEstimated: false,
  warnings: ['La lectura anterior no aparece visible; se infirió por resta.'], chargeItems: []
});
assert.equal(inferredReading.readingStatus, 'estimated');
assert.equal(inferredReading.previousReadingM3, null);
const photoWithMissingMetadata = reconcileWaterBill({
  periodStart: '2026-11-10', periodEnd: '2026-12-10', previousReadingM3: 150, currentReadingM3: 167,
  previousReadingVisible: true, currentReadingVisible: true, previousReadingDateVisible: true, currentReadingDateVisible: true,
  readingStatus: 'actual', consumptionIsEstimated: false,
  warnings: ['No aparece el número de cliente ni la próxima lectura.'], chargeItems: []
});
assert.equal(photoWithMissingMetadata.readingStatus, 'actual');
assert.equal(photoWithMissingMetadata.currentReadingM3, 167);
assert.equal(inferredReading.currentReadingM3, null);

const visiblePhotoReadings = classifyWaterConsumption({}, { extracted: {
  periodStart: '2026-07-07', periodEnd: '2026-08-11', previousReadingM3: 6797,
  currentReadingM3: 7876, readingDifferenceM3: 1079, deductibleM3: 622, billedM3: 457,
  previousReadingVisible: true, currentReadingVisible: true,
  previousReadingDateVisible: true, currentReadingDateVisible: true,
  readingStatus: 'actual', consumptionIsEstimated: false
} });
assert.equal(visiblePhotoReadings.status, 'actual');

const currentPeriodProjection = calculateWaterProjection({
  periodStart: '2026-08-11', expectedCloseDate: '2026-09-09', openingReadingM3: 7876
}, [{ readingAt: '2026-08-19T02:14:40.783Z', readingM3: 7892.713 }], [], new Date('2026-08-19T02:20:00.000Z'));
assert.equal(currentPeriodProjection.consumedM3, 16.713);
assert.equal(currentPeriodProjection.elapsedDays, 8);
assert.equal(currentPeriodProjection.averageDailyM3, 2.089);
assert.equal(currentPeriodProjection.projectedM3, 62.67);
assert.equal(currentPeriodProjection.unitServiceRateClp, 1500);
assert.equal(currentPeriodProjection.projectedAmountClp, 94011);
const customRateProjection = calculateWaterProjection({
  periodStart: '2026-08-11', expectedCloseDate: '2026-09-09', openingReadingM3: 7876
}, [{ readingAt: '2026-08-19T02:14:40.783Z', readingM3: 7892.713 }], [], new Date('2026-08-19T02:20:00.000Z'), 1800);
assert.equal(customRateProjection.unitServiceRateClp, 1800);
assert.equal(customRateProjection.projectedAmountClp, 112813);
assert.deepEqual(waterPeriodFromBill('2026-09-10'), { periodStart: '2026-09-11', expectedCloseDate: '2026-10-10' });
assert.equal(Number((7899.410 - 7897.593).toFixed(3)), 1.817);
const replacementReadings = [
  { readingAt: '2026-08-25T18:01:00.000Z', readingM3: 0, meterCycle: 2, isMeterChange: true },
  { readingAt: '2026-08-25T17:52:10.807Z', readingM3: 7899.410, meterCycle: 1, isMeterChange: false },
  { readingAt: '2026-08-22T21:04:15.778Z', readingM3: 7897.593, meterCycle: 1, isMeterChange: false }
];
const octoberProjection = calculateWaterProjection({
  periodStart: '2026-09-11', expectedCloseDate: '2026-10-10', openingReadingM3: 22.840
}, [{ readingAt: '2026-09-21T20:48:00.000Z', readingM3: 37.670, meterCycle: 2, isMeterChange: false }], [], new Date('2026-09-21T22:12:00.000Z'));
assert.equal(octoberProjection.consumedM3, 14.830);
assert.equal(octoberProjection.elapsedDays, 11);
assert.equal(octoberProjection.averageDailyM3, 1.348);
assert.equal(octoberProjection.readingProjectedM3, 40.45);
assert.equal(octoberProjection.readingProjectedAmountClp, 60668);
const replacementProjection = calculateWaterProjection({
  periodStart: '2026-08-11', expectedCloseDate: '2026-09-09', openingReadingM3: 7876
}, replacementReadings, [], new Date('2026-08-25T18:02:00.000Z'));
assert.equal(replacementProjection.consumedM3, 0, "Una bajada del valor no abre otro ciclo ni fabrica consumo");
assert.equal(normalizeWaterReadingM3('7893,125'), 7893.125);
assert.equal(normalizeWaterReadingM3(7893.1254), 7893.125);
assert.ok(Number.isNaN(normalizeWaterReadingM3('lectura')));
await assert.rejects(() => deleteWaterReading('96342509120972', 'no-valida'), /no es válida/);
assert.equal(validateWaterBillDocuments([{ name: 'cuenta.pdf', mimeType: 'application/pdf', dataUrl: 'data:application/pdf;base64,JVBERi0xLjQK' }]).length, 1);
assert.throws(() => validateWaterBillDocuments([{ name: 'cuenta.txt', mimeType: 'text/plain', dataUrl: 'data:text/plain;base64,SG9sYQ==' }]), /fotografía JPG/);
const waterInterface = readFileSync(new URL('../src/components/WaterCostsPage.tsx', import.meta.url), 'utf8');
assert.match(waterInterface, /<h1>Aguas<\/h1>/);
assert.match(waterInterface, /Consumo diario del período/);
assert.match(waterInterface, /Ingresa el número · foto opcional/);
assert.match(waterInterface, /Sacar foto/);
assert.match(waterInterface, /Elegir del rollo/);
assert.match(waterInterface, /Subir archivo PDF/);
assert.match(waterInterface, /Boleta original respaldada/);
assert.match(waterInterface, /Lecturas conservadas en este período/);
assert.match(waterInterface, /Editar cuenta/);
assert.match(waterInterface, /Guardar cambios/);
assert.doesNotMatch(waterInterface, /Ingresar número lectura de hoy/);
assert.doesNotMatch(waterInterface, /Ocultar detalles y lecturas/);
const waterServer = readFileSync(new URL('../server/waterCosts.js', import.meta.url), 'utf8');
assert.match(waterServer, /Toda lectura posterior al cierre facturado pertenece al nuevo ciclo/);
assert.match(waterServer, /actual_close_date: latest\.period_end/);
assert.match(waterServer, /period_id: current\.id/);
assert.match(waterInterface, /Fecha vencida/);
const realFetch = globalThis.fetch;
const realKey = process.env.OPENAI_API_KEY;
try {
  process.env.OPENAI_API_KEY = 'testing-only';
  const pdf = { name: 'cuenta.pdf', mimeType: '', dataUrl: 'data:application/pdf;base64,JVBERi0xLjQK' };
  const photo = { name: 'cuenta.jpg', mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,/9j/2Q==' };
  for (const [document, type, field] of [[pdf, 'input_file', 'file_data'], [photo, 'input_image', 'image_url']]) {
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const body = JSON.parse(options.body);
      assert.equal(body.store, false);
      const input = body.input[0].content[1];
      assert.equal(input.type, type);
      assert.equal(input[field], document.dataUrl);
      return Response.json({ output_text: JSON.stringify({ amountClp: 18000, warnings: [] }) });
    };
    assert.equal((await extractWaterBill([document])).extracted.amountClp, 18000);
  }
} finally {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = realKey;
}
try {
  Object.assign(process.env, { SUPABASE_URL: 'https://example.invalid', SUPABASE_PUBLISHABLE_KEY: 'test', MISOLAR_DB_KEY: 'test' });
  globalThis.fetch = async (url) => {
    if (url.includes('/solar_sites?')) return Response.json([{ id: 2 }]);
    if (url.includes('/water_bill_documents?')) return Response.json([]);
    if (url.includes('/water_bills?')) return Response.json([
      { id: 2, billing_month: '2026-12-01', period_start: '2026-11-10', period_end: '2026-12-09', billed_m3: 40 },
      { id: 1, billing_month: '2026-11-01', period_start: '2026-10-10', period_end: '2026-11-10', billed_m3: 40 },
    ]);
    if (url.includes('/water_meter_readings?')) return Response.json([
      { id: 3, reading_at: '2026-12-10T03:00:00.000Z', reading_m3: 161 },
      { id: 2, reading_at: '2026-12-10T02:59:59.000Z', reading_m3: 160 },
      { id: 1, reading_at: '2026-11-10T03:00:00.000Z', reading_m3: 120 },
    ]);
    throw new Error(url);
  };
  const bills = await listWaterBills('96342509120972');
  assert.deepEqual(bills.map((bill) => bill.readings.map((reading) => reading.id)), [[2], [1]],
    'El último segundo del cierre chileno se archiva una vez; la medianoche del día siguiente queda vigente.');
} finally {
  globalThis.fetch = realFetch;
}
console.log('water bill reconciliation tests: ok');
