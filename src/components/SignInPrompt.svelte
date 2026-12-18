<script>
import Icon from './Icon.svelte'
import { faChevronRight } from '@fortawesome/free-solid-svg-icons'
import { signInNeeded } from '../data/sync'
</script>

<style>
/* Under the screen's header, full-bleed like the error banner beside it, but
   in the app's own blue, since nothing is broken. */
.sign-in-prompt {
  align-items: center;
  background: var(--primary-fixed);
  color: var(--primary);
  display: flex;
  font-size: 15px;
  font-weight: 600;
  gap: 6px;
  margin: 0 calc(var(--bs-gutter-x) * -0.5);
  padding: 12px 18px;
  text-decoration: none;
}

/* Icon.svelte draws at 1em, so the glyph is sized by its own font-size. */
.chevron {
  display: flex;
  font-size: 12px;
}
</style>

{#if $signInNeeded}
  <a class="sign-in-prompt" href="#/settings">
    <span>Sign in to sync</span>
    <span class="chevron"><Icon icon={faChevronRight} /></span>
  </a>
{/if}
