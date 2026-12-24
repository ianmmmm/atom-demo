/** Fixed B1 book project used by both the offline adapter and the remote preview. */
const app = `import { useEffect, useState } from 'react'
import type { Book, Action } from '../shared/book.ts'
import { BookRow } from './BookRow.tsx'
import './books.css'
export default function App({call}:{call:(a:Action)=>Promise<Book[]>}){
  const [books,setBooks]=useState<Book[]>([])
  const [title,setTitle]=useState('')
  const [error,setError]=useState(false)
  async function update(a:Action) {
    try {setBooks(await call(a));setError(false);if(a.type==='add')setTitle('')}
    catch {setError(true)}
  }
  useEffect(()=>{void update({type:'list'})},[call])
  return <main><h1>书单</h1>
    <input value={title} onChange={e=>setTitle(e.target.value)}/>
    <button disabled={!title.trim()} onClick={()=>update({type:'add',title})}>添加</button>
    {error && <p>操作失败</p>}
    {books.map(b=><BookRow key={b.id} book={b} mark={()=>update({type:'read',id:b.id})}/>)}
  </main>
}`
export const books = [
  { path: 'client/App.tsx', source: app },
  {
    path: 'client/BookRow.tsx',
    source: `import type { Book } from '../shared/book.ts'
export function BookRow({book,mark}:{book:Book;mark:()=>void}){
  return <p>{book.title}<button disabled={book.read} onClick={mark}>已读</button></p>
}`,
  },
  { path: 'client/books.css', source: 'main {max-width: 40rem; margin: auto; color: navy}' },
  {
    path: 'shared/book.ts',
    source: `export type Book = {id:string;title:string;read:boolean}
export type Action = {type:'list'} | {type:'add';title:string} | {type:'read';id:string}`,
  },
  {
    path: 'server/api.ts',
    source: `import type { Store } from '@atom/server'
import type { Action, Book } from '../shared/book.ts'
export default async function api(a:Action,store:Store<Book>){
  if(a.type==='add' && typeof a.title==='string' && a.title.trim())
    await store.add({title:a.title.trim(),read:false})
  else if(a.type==='read' && typeof a.id==='string') await store.patch(a.id,{read:true})
  else if(a.type!=='list') throw new Error('Invalid action')
  return store.list()
}`,
  },
]
