Feature: Syncing
  As a user with more than one device
  I want each device's changes to reach the others
  So that every device shows the same budget

  Background:
    Given the app is running

  Scenario: Seeing an expense from another device
    Given a $12.34 "Groceries" expense from "Checking"
      And a second device
    When both devices sync
    Then the second device should show a $12.34 transaction

  Scenario: Counting expenses that two devices record before syncing
    Given the "Groceries" category has $100.00 remaining
      And an account named "Checking"
      And a second device synced with this one
    When I record a $20.00 "Groceries" expense from "Checking"
      And the second device records a $30.00 "Groceries" expense from "Checking"
      And both devices sync
    Then each device's budget overview should show "Groceries" with $50.00 remaining

  Scenario: Signing in to sync
    Given a $12.34 "Groceries" expense from "Checking"
      And a second device
    When both devices sign in to sync
    Then the second device should show a $12.34 transaction

  Scenario: Signing in with the wrong password
    When I sign in to sync with the wrong password
    Then I should see the error "Could not sign in"

  Scenario: Resuming sync when the app opens
    Given a second device
      And both devices have signed in to sync
    When I reopen the app
      And I record a $12.34 "Groceries" expense from "Checking"
    Then the second device should show a $12.34 transaction

  Scenario: Asking to sign in again once the session has ended
    Given I have signed in to sync
      And my sync session has ended
    When I reopen the app
    Then I should see "Sign in to sync"

  Scenario: Asking to sign in again after the password changes
    Given I have signed in to sync
      And my sync password is changed on another device
    When I record a $12.34 "Groceries" expense from "Checking"
    Then I should see "Sign in to sync"
      And I should not see an error

  Scenario: Syncing quietly through a dropped connection
    Given a second device
      And both devices have signed in to sync
      And I lose my network connection
      And I record a $12.34 "Groceries" expense from "Checking"
    When my network connection comes back
    Then I should not see an error
      And the second device should show a $12.34 transaction

  Scenario: Not asking a device that has never signed in
    Given I have never signed in to sync
    When I open the app
    Then I should not see "Sign in to sync"
