export const chatClock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
const monthDay = new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric'})
const yearMonthDay = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'numeric',day:'numeric'})

// Keep the full date for accessibility. On phones, only repeat the date when it adds context.
export function compactMessageTime(date:Date, today:Date) {
  const time=chatClock.format(date)
  if (date.toDateString()===today.toDateString()) return time
  const calendar=date.getFullYear()===today.getFullYear() ? monthDay : yearMonthDay
  return calendar.format(date)+' '+time
}
