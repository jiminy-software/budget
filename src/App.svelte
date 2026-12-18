<script>
import { refillBudgetCategories } from './data/budget'
import { recordDueRecurringTransactions } from './data/recurringTransactions'
import { checkLocalStorageForData } from './data/migration'
import { setError } from './data/errors'
import { resumeSync } from './data/sync'
import Router from 'svelte-spa-router'
import routes from './views/routes'

const startUp = async () => {
  try {
    await refillBudgetCategories()
    await recordDueRecurringTransactions()
    await checkLocalStorageForData()
  } catch (error) {
    setError('The app could not start cleanly', error.message)
  }
}

// The refill, and the recurring expenses it makes room for, have to finish
// before anything renders: views read category balances as they mount, and a
// child mounts before its parent, so a view rendered alongside this would
// show pre-refill amounts.
const startedUp = startUp()

// Not awaited, so a slow sync server never holds back the first screen.
startedUp.then(resumeSync)
</script>

<div class="container-xl my-3">
  {#await startedUp then}
    <Router {routes}/>
  {/await}
</div>
