export const usableBatteryEnergyLabel = 'Energía utilizable por encima de la reserva';

export const formatBatteryKwh = (value: number) =>
  `${value.toLocaleString('es-CL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kWh`;

export function bankEnergyAboveReserve(soc: number, nominalKwh: number, usableKwh: number) {
  if (!Number.isFinite(soc) || soc < 0 || soc > 100 || nominalKwh <= 0 || usableKwh < 0 || usableKwh > nominalKwh) return null;
  const remainingKwh = nominalKwh * soc / 100;
  const availableKwh = Math.max(0, Math.min(usableKwh, remainingKwh - (nominalKwh - usableKwh)));
  return { remainingKwh, availableKwh };
}
