import React from 'react'

interface ConsentPromptMessageBodyProps {
  className?: string
  listClassName?: string
}

interface ConsentPromptMessageHeaderProps {
  className?: string
}

export const AiConsentPromptMessageHeader = ({
  className,
}: ConsentPromptMessageHeaderProps) => {
  return (
    <div className={className}>
      How AI features use your data
    </div>
  )
}

export const AiConsentPromptMessageBody = ({
  className,
  listClassName,
}: ConsentPromptMessageBodyProps) => {
  return (
    <div className={className}>
      <ul className={listClassName}>
        <li>
          AI features, like this one, can help you with writing your document
          and fixing errors.
        </li>
        <li>
          When you use them, your project content is sent to OpenRouter and to
          the provider of the AI model configured for this instance. Their
          terms apply, and they may store your content or use it to train
          models. Do not use these features for confidential content.
        </li>
        <li>
          Like any AI, these features can make mistakes, so please review all
          suggestions carefully before accepting them.
        </li>
      </ul>
      <p>
        By using these features, you approve the use and sharing of your data in
        this way.
      </p>
    </div>
  )
}
