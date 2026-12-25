/** qrcode-generator (MIT, Kazuhiko Arase), файл перенесён без изменений; нужен только для рисунка ссылки пульта. */
type QRCode = { addData(data: string): void; make(): void; getModuleCount(): number; isDark(row: number, column: number): boolean };
declare const qrcode: (typeNumber: 0, errorCorrectionLevel: "L" | "M" | "Q" | "H") => QRCode;
export default qrcode;
export { qrcode };
