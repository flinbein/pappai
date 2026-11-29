import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {IncomingMessage} from 'node:http';
import express from 'express';
import type {OAuthServerProvider,AuthorizationParams} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import {InvalidGrantError,InvalidClientMetadataError,InvalidTargetError,InvalidScopeError} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {mcpAuthRouter} from '@modelcontextprotocol/sdk/server/auth/router.js';
import {validatePermissions} from './permits.ts';
import type {Store} from './store.ts';

const secret=()=>randomBytes(32).toString('base64url');
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const minute=60_000;
type Pending={params:AuthorizationParams; program:string; name:string; expires:number; session?:string;node?:string};
type Token={program:string;node:string;expires:number};
type Identity={user:string;browserSession:string};
export function mcpOAuth(site:URL,store:Store,identity:(req:IncomingMessage)=>Identity|null,
  approve:(user:string,name:string,permissions:unknown)=>Promise<string>,revoke:(node:string)=>Promise<void>) {
  const resource=new URL('/api/mcp',site);
  const db=store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_programs(id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_tokens(hash TEXT PRIMARY KEY, kind TEXT NOT NULL, program TEXT NOT NULL,
      node TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS mcp_token_expiry ON mcp_tokens(expires)`);
  const pending=new Map<string,Pending>();
  const codes=new Map<string,Pending>();
  const sweep=()=>{
    for(const map of [pending,codes]) for(const [id,item] of map) if(item.expires<=Date.now())map.delete(id);
  };
  function checkResource(requested?:URL) {
    if(requested && requested.href!==resource.href) throw new InvalidTargetError('Unexpected resource');
  }
  function active(node:string) {
    const client=store.get(node);
    return client?.type==='client' && client.status==='working' && store.get(client.parentId!)?.status==='working' ? client.parentId! : null;
  }
  function issue(program:string,node:string) {
    const access=secret(),refresh=secret();
    const save=db.prepare('INSERT INTO mcp_tokens VALUES(?,?,?,?,?)');
    db.prepare('DELETE FROM mcp_tokens WHERE expires<=?').run(Date.now());
    save.run(hash(access),'access',program,node,Date.now()+15*minute);
    save.run(hash(refresh),'refresh',program,node,Date.now()+30*24*60*minute);
    return {access_token:access,token_type:'Bearer',expires_in:900,refresh_token:refresh};
  }
  function token(value:string,kind:string) {
    return db.prepare('SELECT program,node,expires FROM mcp_tokens WHERE hash=? AND kind=? AND expires>?').get(hash(value),kind,Date.now()) as Token|undefined;
  }
  function grant(code:string,program:string) {
    const item=codes.get(hash(code));
    if(!item?.node || item.expires<=Date.now() || item.program!==program || !active(item.node)) throw new InvalidGrantError('Invalid grant');
    return {...item,node:item.node};
  }
  const provider:OAuthServerProvider={
    clientsStore:{
      getClient(id){ const row=db.prepare('SELECT metadata FROM mcp_programs WHERE id=?').get(id);return row && JSON.parse(String(row.metadata)); },
      registerClient(metadata){
        if(metadata.token_endpoint_auth_method!=='none' || !metadata.redirect_uris.length ||
          metadata.redirect_uris.length>8 || !metadata.redirect_uris.every(uri=>{
            const url=new URL(uri);
            return ['localhost','127.0.0.1','[::1]'].includes(url.hostname) && url.protocol==='http:' && !url.username && !url.password && !url.hash;
          })) throw new InvalidClientMetadataError('Use a public client with a loopback callback');
        const client={...metadata,client_id:randomUUID()};
        db.prepare('INSERT INTO mcp_programs VALUES(?,?)').run(client.client_id,JSON.stringify(client));return client;
      }
    },
    async authorize(client,params,res){
      checkResource(params.resource);
      if(params.scopes?.length)throw new InvalidScopeError('Unexpected scope');
      sweep();if(pending.size>=512){res.sendStatus(429);return;}
      const id=secret();
      pending.set(id,{params,program:client.client_id,name:client.client_name||'Local MCP client',expires:Date.now()+10*minute});
      res.redirect(303,'/connect/mcp?request='+id);
    },
    async challengeForAuthorizationCode(client,code){return grant(code,client.client_id).params.codeChallenge;},
    async exchangeAuthorizationCode(client,code,_verifier,redirect,requested){
      checkResource(requested);const item=grant(code,client.client_id);
      if(redirect!==item.params.redirectUri)throw new InvalidGrantError('Invalid grant');
      codes.delete(hash(code));return transaction(()=>issue(client.client_id,item.node));
    },
    async exchangeRefreshToken(client,refresh,scopes,requested){
      checkResource(requested);if(scopes?.length)throw new InvalidScopeError('Unexpected scope');
      const spent=token(refresh,'spent');
      if (spent && spent.program===client.client_id) {
        db.prepare('DELETE FROM mcp_tokens WHERE node=?').run(spent.node);
        await revoke(spent.node);
        throw new InvalidGrantError('Refresh grant revoked');
      }
      return transaction(()=>{
        const row=token(refresh,'refresh');
        if(!row || row.program!==client.client_id || !active(row.node))throw new InvalidGrantError('Invalid grant');
        db.prepare("UPDATE mcp_tokens SET kind='spent' WHERE hash=?").run(hash(refresh));
        return issue(row.program,row.node);
      });
    },
    async verifyAccessToken(value){
      const row=token(value,'access');if(!row || !active(row.node))throw new InvalidGrantError('Invalid grant');
      return {token:value,clientId:row.program,scopes:[],resource,expiresAt:Math.floor(row.expires/1000),extra:{node:row.node}};
    },
  };
  function transaction<T>(operation:()=>T){
    db.exec('SAVEPOINT mcp_token_exchange');
    try {const result=operation();db.exec('RELEASE mcp_token_exchange');return result;}
    catch(error){db.exec('ROLLBACK TO mcp_token_exchange; RELEASE mcp_token_exchange');throw error;}
  }
  const app=express();
  app.disable('x-powered-by');
  app.use(mcpAuthRouter({issuerUrl:site,resourceServerUrl:resource,provider,scopesSupported:[]}));
  app.use('/api/mcp/consent',express.urlencoded({extended:false,limit:'32kb'}));
  app.all('/api/mcp/consent',async(req,res)=>{
    res.setHeader('Referrer-Policy','no-referrer');
    const key=String(req.query.request), item=pending.get(key);
    if(!item || item.expires<=Date.now()){res.status(410).send('Authorization request expired. Reconnect from your client.');return;}
    const who=identity(req);
    if(!who){res.sendStatus(401);return;}
    if(req.method==='GET'){
      if(item.session && item.session!==who.browserSession){res.sendStatus(403);return;}
      item.session=who.browserSession;
      res.json({program:item.name,user:store.get(who.user)!.name});return;
    }
    if(req.method!=='POST' || req.headers.origin!==site.origin || item.session!==who.browserSession){res.sendStatus(403);return;}
    const dest=new URL(item.params.redirectUri);
    if(item.params.state)dest.searchParams.set('state',item.params.state);
    if(req.body?.decision==='deny'){pending.delete(key);dest.searchParams.set('error','access_denied');}
    else {
      if(req.body?.decision!=='allow'){res.sendStatus(400);return;}
      let permissions;
      try {
        permissions=JSON.parse(req.body.permissions);
        validatePermissions(permissions,false);
        if(typeof req.body.name!=='string' || !req.body.name.trim() || req.body.name.length>255) throw Error();
      } catch {res.status(400).send('Enter a connection name and valid permission rules.');return;}
      pending.delete(key);
      try {
        const node=await approve(who.user,req.body.name,permissions);
        const code=secret();codes.set(hash(code),{...item,node,expires:Date.now()+minute});
        dest.searchParams.set('code',code);
      }catch{res.status(403).send('Could not authorize this client. Check your permissions and reconnect.');return;}
    }
    res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'");
    res.json({redirect:dest.href});
  });
  return {app,active,token};
}
