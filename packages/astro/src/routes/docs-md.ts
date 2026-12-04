import type { APIRoute } from 'astro'
import options from 'virtual:fellow:options'
import { docsTopics, linkTopic, readTopic } from '../docs'

export const prerender = true

export function getStaticPaths() {
  const topics = docsTopics(options.root)
  const known = new Set(topics.map((topic) => topic.slug))
  return topics.map((topic) => ({
    params: { slug: topic.slug },
    props: {
      body: linkTopic(topic.slug, readTopic(topic.slug, options.root)!, known, {
        base: options.base,
        repository: options.repository,
      }),
    },
  }))
}

export const GET: APIRoute = ({ props }) =>
  new Response((props as { body: string }).body, { headers: { 'content-type': 'text/markdown; charset=utf-8' } })
