export class NodeStopUnconfirmed extends Error {
  readonly appIds:string[];
  constructor(appIds:string[]) {
    super('Could not confirm executor stop');
    this.appIds=appIds;
  }
}

export function rpcError(error:unknown) {
  return {code:-32000,message:error instanceof Error?error.message:String(error),
    ...(error instanceof NodeStopUnconfirmed && {data:{code:'STOP_UNCONFIRMED',appIds:error.appIds}})};
}
