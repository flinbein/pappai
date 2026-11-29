export async function configuredApp(call,parent,{name,permissions,profile,httpName,source}) {
  const result=await call(parent,'$.children.createApp',{name});
  const {id}=result;
  if(permissions!==undefined) await call(id,'$.permissions.set',{permissions});
  if(profile!==undefined) await call(id,'$.app.profile.set',{profile});
  if(httpName!==undefined) await call(id,'$.app.http.set',{name:httpName});
  if(source!==undefined) await call(id,'$.app.manifest.set',{source});
  return result;
}
