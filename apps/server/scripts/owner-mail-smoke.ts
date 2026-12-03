/** Live, read-only: is the owner's Yandex folder readable through SnarkBridge? Prints counts and subjects, no bodies, no model. */
import { bridgeMailReader } from "../src/owner-mail/digest";

const mail = await bridgeMailReader();
const headers = await mail.list();
console.log(`Писем в окне: ${headers.length}`);
for (const header of headers) console.log(`${header.date} · ${header.from} · ${header.subject}`);
if (headers[0]) console.log(`Текст последнего письма: ${(await mail.read(headers[0].uid)).length} знаков`);
await mail.close();
