import {UserOutlined} from '@ant-design/icons'
import './member-name.css'

type Person={nickname?:string|null;email?:string|null}

export function MemberName({person,showEmail=false}:{person:Person;showEmail?:boolean}) {
  const email=person.email?.trim()
  const name=person.nickname?.trim() || email
  if (!name) return null
  const secondary=showEmail && email && name!==email
  return <span className="vacp-member" title={email && name!==email ? name+' · '+email : name}>
    <UserOutlined aria-hidden/>
    <span className="vacp-member-text">
      <bdi>{name}</bdi>
      {secondary && <small>{email}</small>}
    </span>
  </span>
}
