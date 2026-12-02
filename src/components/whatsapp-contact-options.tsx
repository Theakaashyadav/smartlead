'use client';

import { isWhatsAppGroup, type WhatsAppContact } from '@/lib/simple-shared';
import { Button } from './ui';

export type WhatsAppContactFilter='all'|'contacts'|'groups';

export function whatsAppContactOptions(contacts:WhatsAppContact[],search:string,filter:WhatsAppContactFilter){
  const query=search.trim().toLowerCase();
  return contacts.filter(contact=>{
    const group=isWhatsAppGroup(contact.phone);
    return (filter==='all'||(filter==='groups')===group)&&`${contact.name} ${contact.phone} ${group?'group groups':'contact contacts'}`.toLowerCase().includes(query);
  }).sort((left,right)=>Number(isWhatsAppGroup(left.phone))-Number(isWhatsAppGroup(right.phone))||left.name.localeCompare(right.name));
}

export function WhatsAppContactFilters({contacts,value,onChange,label,disabled=false}:{contacts:WhatsAppContact[];value:WhatsAppContactFilter;onChange:(value:WhatsAppContactFilter)=>void;label:string;disabled?:boolean}){
  const groups=contacts.filter(contact=>isWhatsAppGroup(contact.phone)).length;
  const choices=[['all','All',contacts.length],['contacts','Contacts',contacts.length-groups],['groups','Groups',groups]] as const;
  return <div className="simple-contact-filters" role="group" aria-label={label}>{choices.map(([kind,title,count])=><Button key={kind} type="button" variant={value===kind?'primary':'secondary'} aria-pressed={value===kind} disabled={disabled} onClick={()=>onChange(kind)}>{title} ({count})</Button>)}</div>;
}
