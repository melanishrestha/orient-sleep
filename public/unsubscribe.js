const token=location.hash.slice(1), button=document.querySelector('button'), notice=document.querySelector('#notice')
history.replaceState({},'',location.pathname)
button.onclick=async()=>{
 button.disabled=true
 try {
  const response=await fetch('/api/flow',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'unsubscribe',token})})
  const r=await response.json()
  if(!r.ok) throw Error(r.error)
  notice.textContent='Unsubscribed. You won’t receive another reminder for this code.'
  button.hidden=true
 }catch(e){notice.textContent=e.message;button.disabled=false}
}
