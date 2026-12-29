import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

export function Modal({
  title,
  children,
  close,
  wide = false,
}: {
  title: string
  children: ReactNode
  close: () => void
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const current = ref.current!
    current.showModal()
    return () => current.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={'dialog ' + (wide ? 'wide' : '')}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
    >
      <div className="row">
        <h2>{title}</h2>
        <button title="关闭" className="push" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}
