// The browser exposes numeric status, while a Capacitor bridge can return
// just HTTP_<status>. A network failure is not an access decision.
export function httpStatus(error:unknown):number|undefined {
  const failure=error as {status?:number;code?:string}|undefined
  if(failure?.status!==undefined)return Number(failure.status)
  if(typeof failure?.code==='string' && /^HTTP_\d{3}$/.test(failure.code))return Number(failure.code.slice(5))
}

export function isAccessDenied(error:unknown):boolean {
  const status=httpStatus(error)
  return status===401 || status===403 || status===404
}
