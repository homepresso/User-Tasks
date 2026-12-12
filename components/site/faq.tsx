import type { Faq } from '@/lib/site-copy'

/** Questions as native <details>: keyboard and screen-reader friendly, and works without JavaScript. */
export function FaqAccordion({ faqs, openFirst = false }: { faqs: Faq[]; openFirst?: boolean }) {
  return (
    <div className="s-faq">
      {faqs.map((faq, index) => (
        <details key={faq.question} open={openFirst && index === 0}>
          <summary>{faq.question}</summary>
          <div className="s-faq-answer"><p>{faq.answer}</p></div>
        </details>
      ))}
    </div>
  )
}
