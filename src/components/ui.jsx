import React, { useState } from 'react';

// Small presentational primitives that replicate the DesignComponent
// `style-hover` / `style-focus` attributes by merging an extra style object
// while the element is hovered or focused.

export function HoverButton({ style, hoverStyle, children, onMouseEnter, onMouseLeave, ...rest }) {
  const [hovered, setHovered] = useState(false);
  return (
    <button
      {...rest}
      style={hovered && hoverStyle ? { ...style, ...hoverStyle } : style}
      onMouseEnter={(e) => {
        setHovered(true);
        onMouseEnter && onMouseEnter(e);
      }}
      onMouseLeave={(e) => {
        setHovered(false);
        onMouseLeave && onMouseLeave(e);
      }}
    >
      {children}
    </button>
  );
}

export function HoverDiv({ style, hoverStyle, children, onMouseEnter, onMouseLeave, ...rest }) {
  const [hovered, setHovered] = useState(false);
  return (
    <div
      {...rest}
      style={hovered && hoverStyle ? { ...style, ...hoverStyle } : style}
      onMouseEnter={(e) => {
        setHovered(true);
        onMouseEnter && onMouseEnter(e);
      }}
      onMouseLeave={(e) => {
        setHovered(false);
        onMouseLeave && onMouseLeave(e);
      }}
    >
      {children}
    </div>
  );
}

export function HoverInput({ style, focusStyle, onFocus, onBlur, ...rest }) {
  const [focused, setFocused] = useState(false);
  return (
    <input
      {...rest}
      style={focused && focusStyle ? { ...style, ...focusStyle } : style}
      onFocus={(e) => {
        setFocused(true);
        onFocus && onFocus(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onBlur && onBlur(e);
      }}
    />
  );
}

export function HoverSelect({ style, focusStyle, children, onFocus, onBlur, ...rest }) {
  const [focused, setFocused] = useState(false);
  return (
    <select
      {...rest}
      style={focused && focusStyle ? { ...style, ...focusStyle } : style}
      onFocus={(e) => {
        setFocused(true);
        onFocus && onFocus(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onBlur && onBlur(e);
      }}
    >
      {children}
    </select>
  );
}

// #link: three stitch bars — the board's own "these two are joined" language —
// marking a task that is tied to a to-do. Sits at the start of the name on the
// board card and on the matching to-do row.
export const StitchMark = ({ title }) => (
  <span className="link-stitch" title={title || 'Linked to a to-do'} aria-label="Linked to a to-do">
    <i />
    <i />
    <i />
  </span>
);

// #agent: a task or to-do the agent created, not the user. A mono prompt caret —
// "a machine typed this line". Corner of a board card, start of a to-do row.
export const AgentMark = ({ title }) => (
  <span className="agent-mark" title={title || 'Created by the agent'} aria-label="Created by the agent">
    &gt;_
  </span>
);
