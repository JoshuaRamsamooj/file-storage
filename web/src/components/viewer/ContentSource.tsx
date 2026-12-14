import { createContext, useContext } from 'react';
import { api, type ContentSource } from '../../api/client';

/** Where the viewer loads file content from; the signed-in API unless a public link page says otherwise. */
export const ContentSourceContext = createContext<ContentSource>(api);

export const useContentSource = () => useContext(ContentSourceContext);
