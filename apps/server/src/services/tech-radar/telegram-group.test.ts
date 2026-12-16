import {describe,it,expect} from "vitest";
import {groupResult} from "./telegram-group";
import type {TelegramSource} from "./telegram";
const source:TelegramSource={id:"tg_group_test",kind:"group",handle:"AironicallyChat",enabled:true,addedAt:"2026-12-12",intervalMinutes:60,cursor:{post:10},stats:{messages:0,links:0,github:0,other:0},recentOther:[]};
describe("Telegram group",()=>{
 it("reads standalone group messages, not channel comments",()=>{
 const r=groupResult({ok:true,title:"Group",cursor:12,more:true,messages:[{id:12,date:null,text:"video",links:["https://youtube.com/watch?v=jxJPfiAYMtE","https://github.com/Owner/Repo/issues/1"]}]},source);
 expect(r.messages[0].key).toBe("AironicallyChat/12");expect(r.messages[0].links).toContain("https://github.com/owner/repo");expect(r.cursor.post).toBe(12);expect(r.overflow).toEqual([12]);
 });
 it("preserves the private Telegram message link",()=>{
 const r=groupResult({ok:true,title:"Group",cursor:91412,more:false,messages:[{id:91412,date:null,text:"video",links:[]}]},{...source,handle:"c/2210543990"});
 expect(r.messages[0].key).toBe("c/2210543990/91412");
 });
 it("distinguishes authorization from empty history and rejects invalid cursors",()=>{
 expect(()=>groupResult({ok:false,error:"NOT_CONFIGURED"},source)).toThrow(/connect-radar-telegram/);
 expect(()=>groupResult({ok:true,title:"Group",cursor:13,more:false,messages:[]},source)).toThrow(/курсор/);
 expect(groupResult({ok:true,title:"Group",cursor:10,more:false,messages:[]},source).messages).toEqual([]);
 });
});
