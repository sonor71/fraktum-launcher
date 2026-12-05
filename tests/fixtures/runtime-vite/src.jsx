import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';

function Screen() {
  const [count, setCount] = useState(0);
  return <button id="counter" onClick={() => setCount(count + 1)}>Runtime count {count}</button>;
}
createRoot(document.getElementById('root')).render(<Screen />);
