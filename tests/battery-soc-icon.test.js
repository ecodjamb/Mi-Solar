import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const source=fs.readFileSync(new URL('../src/components/SimpleEnergyFlow.tsx',import.meta.url),'utf8');

assert.match(source,/Math\.max\(0, Math\.min\(100,/,'El SOC debe limitarse entre 0 y 100%.');
assert.match(source,/offset=\{`\$\{level\}%`\}/,'El corte del gradiente debe depender del SOC real.');
assert.match(source,/fill=\{`url\(#\$\{gradientId\}\)`\}/,'El cuerpo visible de la batería debe usar el gradiente dinámico.');
assert.match(source,/data-soc=\{rounded\}/,'El SOC renderizado debe quedar disponible para verificación visual.');
assert.match(source,/Math\.abs\(differenceSocPoints\) <= 5/,'La conciliación debe aceptar un margen de cinco puntos de SOC.');
assert.match(source,/bank\.nominalKwh \* endSoc \/ 100/,'La energía almacenada debe calcularse desde el SOC y la capacidad nominal del banco.');
assert.match(source,/today\.charge - today\.discharge/,'La variación diaria debe descontar la energía entregada de la cargada.');
assert.match(source,/Coincide con el SOC/,'La tarjeta debe mostrar el estado correcto con punto verde.');
assert.match(source,/Diferencia por revisar/,'La tarjeta debe advertir en amarillo una diferencia superior al margen.');

const energySource = fs.readFileSync(new URL('../src/utils/batteryEnergy.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(energySource, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { bankEnergyAboveReserve, usableBatteryEnergyLabel } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
assert.equal(usableBatteryEnergyLabel, 'Energía utilizable por encima de la reserva');
assert.equal(bankEnergyAboveReserve(100, 20.48, 19.456).availableKwh, 19.456);
assert.equal(bankEnergyAboveReserve(50, 20.48, 19.456).availableKwh.toFixed(2), '9.22');
assert.equal(bankEnergyAboveReserve(4, 20.48, 19.456).availableKwh, 0);
assert.equal(bankEnergyAboveReserve(NaN, 20.48, 19.456), null);
assert.match(source,/batteryAvailableWh/,'Puerto Montt debe usar la energía sobre la reserva de la API.');
assert.match(source,/title="Batería" showTitle=\{presentationMode\} value=\{socLabel\}/,'En Inicio el porcentaje es el dato principal y no se duplica como título.');
assert.match(source,/subtitle=\{presentationMode \? batteryEnergyLabel : undefined\}/,'El saldo aparece en la cabecera solo en Monitor.');
assert.match(source,/Hoy: cargada[^\n]+\n\s*\{!presentationMode && batteryEnergyLabel && <div className="home-battery-energy[^"]*">\s*<span[^>]*>\{batteryEnergyLabel\}<\/span><span>Energía útil restante<\/span>/,'En Inicio el saldo útil va debajo de los acumulados diarios.');
assert.match(source,/presentationMode && batteryConsistency && batteryBank && <BatteryConsistencyBadge/,'El indicador de coincidencia ya no se muestra en Inicio.');
const css = fs.readFileSync(new URL('../src/styles/app.css',import.meta.url),'utf8');
assert.match(css,/\.simple-battery\.is-home-battery \.home-battery-energy\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*border:[^}]*font-size:\s*inherit/);

console.log('battery-soc-icon.test.js OK');
