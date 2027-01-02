const CACHE = new Map();
const MEMECOIN_TERMS = /\b(memecoins?|meme\s+coins?|meme\s+tokens?|shitcoins?|pump\s*\.?\s*fun|pumpfun|bonk|dogwifhat|\bwif\b|\bpepe\b|floki|book\s+of\s+meme|popcat|cat\s+in\s+a\s+dogs\s+world|\bmew\b)\b/i;
const NON_MEME_MARKETS = /\b(forex|fx|xauusd|xagusd|gold|silver|us30|us100|nas100|nasdaq|dow\s+jones|dax|ger40|uk100|ftse|indices|index trading|currency pairs|eurusd|gbpusd|futures trading|stocks?|equities|options trading)\b/i;
const DISCOVERY_QUERY = 'memecoin OR "meme coin" OR "meme token" OR pump.fun OR pumpfun OR BONK OR dogwifhat OR WIF OR PEPE OR FLOKI OR POPCAT';
function send(res,status,body){return res.status(status).set("Cache-Control","no-store").json(body)}
function qualifies(item){const text=[item.snippet?.title,item.snippet?.description,item.snippet?.channelTitle].filter(Boolean).join(" ");return !NON_MEME_MARKETS.test(text)&&MEMECOIN_TERMS.test(text)}
async function youtube(path){const key=process.env.YOUTUBE_API_KEY;if(!key){const e=new Error("YouTube API key is not configured.");e.status=503;throw e}const url=new URL("https://www.googleapis.com/youtube/v3/"+path);url.searchParams.set("key",key);const response=await fetch(url,{signal:AbortSignal.timeout(15000)});const data=await response.json();if(!response.ok){const reason=data?.error?.errors?.[0]?.reason||"";const e=new Error(reason==="quotaExceeded"?"YouTube daily API quota reached. Try again tomorrow.":data?.error?.message||"YouTube API request failed.");e.status=response.status===403?503:502;throw e}return data}
export default async function youtubeHandler(req,res){
 if(req.method!=="GET")return send(res,405,{ok:false,error:"Method not allowed."});
 const action=String(req.query?.action||"discover"),query=String(req.query?.q||"").trim().slice(0,80);
 if(!["discover","search"].includes(action))return send(res,400,{ok:false,error:"Unknown YouTube action."});
 if(action==="search"&&query.length<2)return send(res,400,{ok:false,error:"Enter at least 2 characters."});
 const cacheKey=action+":"+query.toLowerCase(),cached=CACHE.get(cacheKey);if(cached&&cached.expiresAt>Date.now())return send(res,200,cached.data);
 try{
  const q=action==="discover"?DISCOVERY_QUERY:'('+query.replace(/[|]/g," ") +') (memecoin OR "meme coin" OR "meme token" OR pump.fun OR pumpfun OR BONK OR dogwifhat OR WIF OR PEPE OR FLOKI OR POPCAT)';
  const params=new URLSearchParams({part:"snippet",type:"video",eventType:"live",maxResults:"50",q});
  const found=await youtube("search?"+params.toString());
  const candidates=(found.items||[]).filter(item=>item.id?.videoId&&qualifies(item));
  if(!candidates.length){const data={ok:true,mode:action,streamers:[]};CACHE.set(cacheKey,{data,expiresAt:Date.now()+45000});return send(res,200,data)}
  const ids=candidates.map(item=>item.id.videoId).slice(0,50);
  const details=await youtube("videos?"+new URLSearchParams({part:"snippet,liveStreamingDetails,statistics",id:ids.join(",")}));
  const liveIds=new Set((details.items||[]).filter(v=>v.snippet?.liveBroadcastContent==="live"&&v.liveStreamingDetails?.actualStartTime&&!v.liveStreamingDetails?.actualEndTime&&qualifies(v)).map(v=>v.id));
  const streams=candidates.filter(item=>liveIds.has(item.id.videoId)).map(item=>{
   const video=(details.items||[]).find(v=>v.id===item.id.videoId)||{},snippet=video.snippet||item.snippet||{},videoId=item.id.videoId;
   return {id:videoId,login:snippet.channelId||item.snippet.channelId,name:snippet.channelTitle||item.snippet.channelTitle,title:snippet.title||item.snippet.title,game:"Memecoin trading",platform:"youtube",live:true,viewers:Number(video.liveStreamingDetails?.concurrentViewers||0),thumbnail:snippet.thumbnails?.high?.url||snippet.thumbnails?.medium?.url||item.snippet.thumbnails?.high?.url||"",url:"https://www.youtube.com/watch?v="+encodeURIComponent(videoId),embedUrl:"https://www.youtube.com/embed/"+encodeURIComponent(videoId)};
  }).sort((a,b)=>b.viewers-a.viewers);
  const data={ok:true,mode:action,streamers};CACHE.set(cacheKey,{data,expiresAt:Date.now()+45000});return send(res,200,data);
 }catch(error){return send(res,error.status||502,{ok:false,error:error.message||"YouTube Live is temporarily unavailable."})}
}