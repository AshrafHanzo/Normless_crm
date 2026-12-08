require('dotenv').config();
const db=require('./db/connection');const sr=require('./services/shiprocket');
(async()=>{
 const rows=(await db.query("select order_number from shipping_unserviceable order by last_at desc limit 6")).rows.map(r=>r.order_number);
 console.log(rows);
 const out=await sr.build(rows);
 require('fs').writeFileSync('/private/tmp/claude-501/-Users-sadam-Documents-normless-app-Normless-crm/5a7826ef-2484-4a57-b889-137af3300bb0/scratchpad/sr-test.xlsx',out.buffer);
 console.log(out.count,out.skipped);process.exit(0)})().catch(e=>{console.log(e);process.exit(1)});
