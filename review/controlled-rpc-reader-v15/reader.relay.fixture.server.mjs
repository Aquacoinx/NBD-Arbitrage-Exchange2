import http from "node:http";
const requestId="0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const sourceHash="2222222222222222222222222222222222222222222222222222222222222222";
const destinationHash="0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const recipient="RelayFeeRecipient111111111111111111111111111";
const request={id:requestId,status:"success",data:{
 inTxs:[{txHash:sourceHash}],outTxs:[{txHash:destinationHash}],
 fees:{actual:{platform:{usd:"0.25",amountFormatted:"0.01",recipient}},currency:{address:"So11111111111111111111111111111111111111112",symbol:"SOL",decimals:9,chainId:792703809}},
 route:{actual:{
  origin:{inputCurrency:{amount:"1",amountFormatted:"1",currency:{address:"So11111111111111111111111111111111111111112",symbol:"SOL",decimals:9,chainId:792703809}}},
  destination:{outputCurrency:{amount:"100",amountFormatted:"100",currency:{address:"0x0000000000000000000000000000000000000001",symbol:"NBB",decimals:18,chainId:4663}}}
 }},
 feeSponsorship:{actual:{components:{platform:{total:{amountUsd:"0.25"},userPays:{amountUsd:"0.25"},sponsored:{amountUsd:"0"}}}}}
}};
http.createServer((req,res)=>{
 const u=new URL(req.url,"http://127.0.0.1");
 if(u.pathname!=="/requests/v3"||u.searchParams.get("id")!==requestId||u.searchParams.get("includeAuthenticatedData")!=="true"||req.headers["x-api-key"]!=="isolated-relay-key"){
  res.writeHead(400,{"content-type":"application/json"});res.end(JSON.stringify({error:"unexpected Relay fixture request",path:u.pathname,query:Object.fromEntries(u.searchParams)}));return;
 }
 res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({requests:[request]}));
}).listen(3004,"127.0.0.1");
