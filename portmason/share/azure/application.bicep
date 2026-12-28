targetScope = 'resourceGroup'

param containerEnvironmentId string
param identityId string
param acrLoginServer string
@secure()
param servicesConfig object
param jobReplicaTimeout int = 1800
param jobReplicaRetryLimit int = 1
param jobParallelism int = 1
param jobCompletionCount int = 1
// The Compose scheduler's SCHEDULE_* entries as Logic Apps (pm-deploy-azure): each sends
// { kind: 'scheduled', task } to the worker's Service Bus queue on its recurrence, the way Cloud
// Scheduler publishes to Pub/Sub on GCP. No scheduler container runs in Azure.
param schedulesConfig object = { items: [] }
param serviceBusNamespace string = ''
param stack string = ''

var services = servicesConfig.items
var apps = filter(services, service => service.role != 'jobs')
var jobs = filter(services, service => service.role == 'jobs')

resource containerApps 'Microsoft.App/containerApps@2024-03-01' = [for service in apps: {
  name: service.name
  location: resourceGroup().location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    managedEnvironmentId: containerEnvironmentId
    configuration: union({
      activeRevisionsMode: 'Single'
      registries: [
        {
          server: acrLoginServer
          identity: identityId
        }
      ]
    }, service.externalIngress ? {
      ingress: {
        external: true
        targetPort: service.targetPort
        transport: 'auto'
        allowInsecure: false
        // Declared on every deploy (pm-deploy-azure: AZURE_CUSTOM_DOMAIN_CERTIFICATE), so a deploy
        // keeps the app's custom domain instead of dropping it.
        customDomains: service.?customDomains ?? []
      }
    } : {})
    template: {
      containers: [
        {
          name: service.name
          image: service.image
          command: service.command
          args: service.args
          env: service.env
          resources: {
            cpu: service.cpu
            memory: service.memory
          }
        }
      ]
      // A worker with a Service Bus queue (scaleQueue) scales on it: zero replicas while it is empty.
      scale: union({
        minReplicas: service.minReplicas
        maxReplicas: service.maxReplicas
      }, empty(service.?scaleQueue ?? '') ? {} : {
        rules: [
          {
            name: 'service-bus-queue'
            custom: {
              type: 'azure-servicebus'
              identity: identityId
              metadata: {
                queueName: service.scaleQueue
                namespace: serviceBusNamespace
                messageCount: '1'
              }
            }
          }
        ]
      })
    }
  }
}]

resource containerJobs 'Microsoft.App/jobs@2023-05-01' = [for service in jobs: {
  name: service.name
  location: resourceGroup().location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    environmentId: containerEnvironmentId
    configuration: union({
      replicaTimeout: jobReplicaTimeout
      replicaRetryLimit: jobReplicaRetryLimit
      registries: [
        {
          server: acrLoginServer
          identity: identityId
        }
      ]
    }, empty(service.schedule) ? {
      triggerType: 'Manual'
      manualTriggerConfig: {
        parallelism: jobParallelism
        replicaCompletionCount: jobCompletionCount
      }
    } : {
      triggerType: 'Schedule'
      scheduleTriggerConfig: {
        cronExpression: service.schedule
        parallelism: jobParallelism
        replicaCompletionCount: jobCompletionCount
      }
    })
    template: {
      containers: [
        {
          name: service.name
          image: service.image
          command: service.command
          args: service.args
          env: service.env
          resources: {
            cpu: service.cpu
            memory: service.memory
          }
        }
      ]
    }
  }
}]

resource schedules 'Microsoft.Logic/workflows@2019-05-01' = [for schedule in schedulesConfig.items: {
  name: schedule.name
  location: resourceGroup().location
  // pm-deploy-azure finds the stack's schedules by these tags to remove ones Compose no longer has.
  tags: {
    'portmason-stack': stack
    'portmason-schedule': schedule.task
  }
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    state: 'Enabled'
    definition: {
      '$schema': 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#'
      contentVersion: '1.0.0.0'
      triggers: {
        schedule: {
          type: 'Recurrence'
          recurrence: schedule.recurrence
        }
      }
      actions: {
        // The same message and REST call the foundation's Service Bus queue provider publishes,
        // authenticated as the runtime identity (it holds Service Bus data rights on the namespace).
        publish: {
          type: 'Http'
          inputs: {
            method: 'POST'
            uri: 'https://${serviceBusNamespace}.servicebus.windows.net/${schedule.queue}/messages?api-version=2017-04'
            headers: {
              'Content-Type': 'application/json'
              BrokerProperties: '{"MessageId":"@{workflow().run.name}"}'
            }
            body: {
              kind: 'scheduled'
              task: schedule.task
              id: '@{workflow().run.name}'
              publishedAt: '@{utcNow()}'
            }
            authentication: {
              type: 'ManagedServiceIdentity'
              identity: identityId
              audience: 'https://servicebus.azure.net'
            }
            // An HTTP action's retry policy belongs inside its inputs.
            retryPolicy: {
              type: 'exponential'
              count: 3
              interval: 'PT30S'
            }
          }
        }
      }
    }
  }
}]

output applicationUrls array = [for (service, index) in apps: service.externalIngress ? 'https://${containerApps[index].properties.configuration.ingress.fqdn}' : '']
output containerAppNames array = [for (service, index) in apps: containerApps[index].name]
output containerJobNames array = [for (service, index) in jobs: containerJobs[index].name]
output scheduleNames array = [for (schedule, index) in schedulesConfig.items: schedules[index].name]
