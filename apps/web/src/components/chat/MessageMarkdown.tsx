import { lazy, memo, Suspense, useEffect, useRef, useState } from 'react'
import { Sources, type SourcesProps } from '@ant-design/x'
import { XMarkdown, type ComponentProps, type XMarkdownProps } from '@ant-design/x-markdown'
import '@ant-design/x-markdown/themes/light.css'
import { isTextDiagram } from './text-diagram'
import { TeamFileLink } from './TeamDeliverables'
import { InlineImage } from './InlineImage'

const CodeHighlighter = lazy(() => import('@ant-design/x/es/code-highlighter'))
const Mermaid = lazy(() => import('@ant-design/x/es/mermaid'))
const MathMarkdown = lazy(() => import('./MathMarkdown'))
const diagramConfig = { securityLevel: 'strict' as const, htmlLabels: false, suppressErrorRendering: true }
const streaming = { hasNextChunk: true, incompleteMarkdown: 'complete', incremental: true, tail: true } as const

function MarkdownCode({ children, lang, block, streamStatus }: ComponentProps) {
  if (!block) return <code>{children}</code>
  const plain = <pre><code>{children}</code></pre>
  if (streamStatus === 'loading' || typeof children !== 'string') return plain
  const language = lang?.split(/\s+/)[0]
  return <Suspense fallback={plain}>
    {language?.toLowerCase() === 'mermaid' && isTextDiagram(children)
      ? <Mermaid config={diagramConfig}>{children}</Mermaid>
      : <CodeHighlighter lang={language || 'text'} prismLightMode={false}>{children}</CodeHighlighter>}
  </Suspense>
}

const components = {
  table: ({ children }: ComponentProps) => <div className="vacp-markdown-table" role="region" aria-label="消息表格" tabIndex={0}>
    <table>{children}</table>
  </div>,
  pre: ({ children }: ComponentProps) => <div className="vacp-chat-pre">{children}</div>,
  code: MarkdownCode,
  img: ({ src, alt, streamStatus }: ComponentProps) => {
    const name=typeof alt==='string' && alt ? alt : '图片'
    return streamStatus!=='loading' && typeof src==='string' && /^https?:\/\//i.test(src) &&
      (location.protocol!=='https:' || /^https:/i.test(src))
      ? <InlineImage key={src} url={src} name={name}/>
      : <span>{name}</span>
  },
}
const teamComponents={...components,a:TeamFileLink}
const attachmentComponents={...components,img:({alt}:ComponentProps)=><span>{typeof alt==='string' && alt || '嵌入图片'}</span>}

type SourceList = NonNullable<SourcesProps['items']>

export function MessageSources({ title, items }: { title: string; items: SourceList }) {
  const [expanded, setExpanded] = useState(false)
  return <Sources title={<button type="button" className="vacp-chat-disclosure" aria-expanded={expanded}>{title}（{items.length}）</button>}
    expanded={expanded} onExpand={setExpanded} items={items.map(item => ({
      ...item, url: item.url && /^https?:\/\//i.test(item.url) ? item.url : undefined,
    }))} />
}

export const MessageMarkdown = memo(function MessageMarkdown({ text, live, collectLinks, teamFiles, attachment }: {
  text: string; live: boolean; collectLinks: boolean;teamFiles?:boolean;attachment?:boolean
}) {
  const body = useRef<HTMLDivElement>(null)
  const [links, setLinks] = useState<SourceList>([])
  useEffect(() => {
    if (live || !collectLinks || !body.current) return
    const found = new Map<string, SourceList[number]>()
    for (const anchor of Array.from(body.current.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
      if (!/^https?:\/\//i.test(anchor.getAttribute('href') ?? '') || anchor.closest('.vacp-chat-pre')) continue
      if (!found.has(anchor.href)) {
        found.set(anchor.href, { key: anchor.href, url: anchor.href, title: anchor.textContent?.trim() || anchor.hostname })
      }
    }
    setLinks(previous => found.size || previous.length ? Array.from(found.values()) : previous)
  }, [text, live, collectLinks])
  const props: XMarkdownProps = { content: text, className: 'x-markdown-light', components:attachment?attachmentComponents:teamFiles?teamComponents:components,
    escapeRawHtml: true, openLinksInNewTab: true, streaming: live ? streaming : false }
  const markdown = <XMarkdown {...props} />
  return <>
    <div ref={body} className="vacp-chat-markdown">
      {/\$\$|\$[^\s$][^$\n]*\$|\\\(|\\\[/.test(text)
        ? <Suspense fallback={markdown}><MathMarkdown {...props} /></Suspense> : markdown}
    </div>
    {!live && collectLinks && links.length > 0 && <MessageSources title="消息中的链接" items={links} />}
  </>
})
