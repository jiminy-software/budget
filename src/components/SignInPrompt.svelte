<script>
import { signInNeeded } from '../data/sync'
</script>

<style>
/* Under the screen's header, full-bleed like the error banner beside it, but
   in the app's own blue, since nothing is broken. */
.sign-in-prompt {
  background: var(--primary-fixed);
  color: var(--primary);
  display: block;
  font-size: 15px;
  font-weight: 600;
  margin: 0 calc(var(--bs-gutter-x) * -0.5);
  padding: 12px 18px;
  text-decoration: none;
}
</style>

{#if $signInNeeded}
  <a class="sign-in-prompt" href="#/settings">Sign in to sync</a>
{/if}
