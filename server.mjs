import express from "express";
import helmet from "helmet";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BotManager } from "./bot-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const manager = new BotManager();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "emoxxbot";
const SESSION_SECRET = process.env.SESSION_SECRET || "";
const sessions = new Map();
const loginAttempts = new Map();

if (ADMIN_PASSWORD.length < 8 || SESSION_SECRET.length < 32) {
  console.error("ADMIN_PASSWORD must be at least 8 characters and SESSION_SECRET at least 32 characters.");
  process.exit(1);
}

app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "15mb" }));

app.get("/healthz", (_req, res) => res.status(200).json({ ok: true }));

function safeEqual(a,b) {
  const x=Buffer.from(String(a)); const y=Buffer.from(String(b));
  return x.length===y.length && crypto.timingSafeEqual(x,y);
}
function sign(value) {
  return crypto.createHmac("sha256",SESSION_SECRET).update(value).digest("hex");
}
function auth(req,res,next) {
  const token=req.headers.cookie?.split(";").map(x=>x.trim()).find(x=>x.startsWith("emoxx_session="))?.slice(14);
  if (!token) return res.status(401).json({error:"Login required"});
  const [id,mac]=decodeURIComponent(token).split(".");
  const record=sessions.get(id);
  if (!record || !safeEqual(mac,sign(id)) || record.expires<Date.now()) {
    sessions.delete(id); return res.status(401).json({error:"Session expired"});
  }
  req.adminSession=id; next();
}
app.post("/api/login",(req,res)=>{
  const password=String(req.body?.password||"");
  if (!safeEqual(password,ADMIN_PASSWORD)) return res.status(401).json({error:"Incorrect password"});
  const id=crypto.randomBytes(32).toString("hex");
  sessions.set(id,{expires:Date.now()+8*60*60*1000});
  res.setHeader("Set-Cookie",`emoxx_session=${encodeURIComponent(id+"."+sign(id))}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${process.env.NODE_ENV==="production"?"; Secure":""}`);
  res.json({ok:true});
});
app.post("/api/logout",auth,(req,res)=>{
  sessions.delete(req.adminSession);
  res.setHeader("Set-Cookie","emoxx_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
  res.json({ok:true});
});
app.get("/api/me",auth,(_req,res)=>res.json({ok:true}));
app.get("/api/status",auth,(_req,res)=>{
  const list=[...manager.sessions.values()].map(s=>({
    id:s.botId, phone:s.phoneNumber, connected:Boolean(s.connected),
    connecting:Boolean(s.connecting), pairingCode:s.pairingCode||null,
    pairingCodeAt:s.pairingCodeAt||null
  }));
  const menuPicPath = path.join(process.env.DATA_DIR || path.join(__dirname, "data"), "menu_pic.jpg");
  res.json({sessions:list,online:list.filter(x=>x.connected).length,total:list.length,uptime:process.uptime(),menuPicSet:fs.existsSync(menuPicPath)});
});
app.post("/api/connect-all",auth,async(_req,res)=>{
  try {
    const results=await manager.reconnectAll();
    res.json({ok:true,results});
  } catch(e) { res.status(500).json({error:e.message||"Could not start connections"}); }
});
app.post("/api/menu-picture",auth,(req,res)=>{
  try {
    const raw=String(req.body?.image||"");
    const match=raw.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if(!match) return res.status(400).json({error:"JPG, PNG ya WEBP image upload karo."});
    const buffer=Buffer.from(match[2],"base64");
    if(!buffer.length || buffer.length>10*1024*1024) return res.status(400).json({error:"Image maximum 10 MB honi chahiye."});
    const valid=(match[1]==="image/jpeg" && buffer[0]===0xff && buffer[1]===0xd8)
      || (match[1]==="image/png" && buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
      || (match[1]==="image/webp" && buffer.toString("ascii",0,4)==="RIFF" && buffer.toString("ascii",8,12)==="WEBP");
    if(!valid) return res.status(400).json({error:"Image file valid nahi hai."});
    const dataDir=process.env.DATA_DIR || path.join(__dirname,"data");
    fs.mkdirSync(dataDir,{recursive:true});
    fs.writeFileSync(path.join(dataDir,"menu_pic.jpg"),buffer);
    res.json({ok:true});
  } catch(e) { res.status(400).json({error:e.message||"Image upload failed"}); }
});
app.post("/api/sessions",auth,async(req,res)=>{
  try {
    const id=await manager.addSession(req.body?.phone);
    res.status(201).json({ok:true,id});
  } catch(e) { res.status(400).json({error:e.message||"Could not add session"}); }
});
app.use(express.static(path.join(__dirname,"public"),{index:"index.html"}));
app.get("*",(_req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));

await manager.initializeForWeb();
app.listen(PORT,HOST,()=>console.log(`EMOXX WEB PANEL running at http://${HOST}:${PORT}`));
