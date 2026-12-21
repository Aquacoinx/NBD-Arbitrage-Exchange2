import http from "node:http";

const signature = "2222222222222222222222222222222222222222222222222222222222222222";
const payer = "FeePayer111111111111111111111111111111111";
const sourceAccount = "SourceToken111111111111111111111111111111";
const recipient = "RelayFeeRecipient111111111111111111111111111";
const mint = "So11111111111111111111111111111111111111112";
const fixture = {
  jsonrpc: "2.0", id: 1,
  result: {
    slot: 345678901, blockTime: 1797850000,
    transaction: { message: {
      accountKeys: [
        { pubkey: payer, signer: true },
        { pubkey: sourceAccount, signer: false },
        { pubkey: recipient, signer: false }
      ],
      instructions: [{
        program: "spl-token",
        parsed: { type: "transferChecked", info: {
          source: sourceAccount, destination: recipient, mint,
          authority: payer, tokenAmount: { amount: "10000000", decimals: 9, uiAmountString: "0.01", mint }
        }}
      }]
    }},
    meta: {
      err: null, fee: 5000,
      preTokenBalances: [{ accountIndex: 1, owner: payer, mint }],
      postTokenBalances: [{ accountIndex: 1, owner: payer, mint }]
    }
  }
};
http.createServer(async (req,res)=>{
  let body="";for await(const chunk of req)body+=chunk;
  const parsed=JSON.parse(body||"{}");
  if(parsed.method!=="getTransaction"||parsed.params?.[0]!==signature){
    res.writeHead(400,{"content-type":"application/json"});
    res.end(JSON.stringify({jsonrpc:"2.0",id:parsed.id??1,error:{code:-32602,message:"unexpected fixture request"}}));return;
  }
  res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({...fixture,id:parsed.id??1}));
}).listen(3002,"127.0.0.1");
