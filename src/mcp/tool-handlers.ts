import {
  KommoAPI,
  type CustomFieldInput,
  type EventEntityType,
  type KommoEntityType,
  type LeadOrderField,
  type SortDirection,
  type TagInput,
  type UnsortedListOptions,
} from '../kommo-api.js';
import { handleAskKommo } from '../ask-kommo.js';
import type { McpToolResult } from './types.js';

function textResult(data: unknown): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(message: string): McpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function isEntityType(value: unknown): value is KommoEntityType {
  return value === 'leads' || value === 'contacts' || value === 'companies';
}

export async function executeTool(
  kommoAPI: KommoAPI,
  name: string,
  args: Record<string, unknown> | undefined,
): Promise<McpToolResult> {
  switch (name) {
    case 'get_account':
      return textResult(await kommoAPI.getAccount());

    case 'get_leads': {
      return textResult(
        await kommoAPI.listLeads({
          limit: (args?.limit as number) || 250,
          page: (args?.page as number) || 1,
          query: args?.query as string | undefined,
          orderBy: args?.order_by as LeadOrderField | undefined,
          orderDirection: args?.order_dir as SortDirection | undefined,
          createdFrom: args?.created_from as string | undefined,
          createdTo: args?.created_to as string | undefined,
          updatedFrom: args?.updated_from as string | undefined,
          updatedTo: args?.updated_to as string | undefined,
          pipelineId: args?.pipeline_id as number | undefined,
          statusId: args?.status_id as number | undefined,
          responsibleUserId: args?.responsible_user_id as number | undefined,
          withParam: args?.with as string | undefined,
        }),
      );
    }

    case 'get_lead': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      return textResult(await kommoAPI.getLead(id));
    }

    case 'create_lead':
      return textResult(await kommoAPI.createLead(args || {}));

    case 'update_lead': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      const { id: _id, ...updateData } = args || {};
      return textResult(await kommoAPI.updateLead(id, updateData));
    }

    case 'move_lead': {
      const leadId = args?.lead_id as number;
      const statusId = args?.status_id as number;
      const pipelineId = args?.pipeline_id as number | undefined;
      if (typeof leadId !== 'number' || typeof statusId !== 'number') {
        return errorResult('Requer lead_id e status_id (números).');
      }
      if (pipelineId) {
        return textResult(await kommoAPI.moveLeadToPipeline(leadId, pipelineId, statusId));
      }
      return textResult(await kommoAPI.moveLeadToStatus(leadId, statusId));
    }

    case 'get_pipelines': {
      const pipelineId = args?.pipeline_id as number | undefined;
      if (pipelineId) {
        const [pipeline, statuses] = await Promise.all([
          kommoAPI.getPipeline(pipelineId),
          kommoAPI.getLeadStatuses(pipelineId),
        ]);
        return textResult({ pipeline, statuses });
      }
      return textResult(await kommoAPI.getPipelines());
    }

    case 'get_sales_report': {
      const now = new Date();
      const monthAgo = new Date(now);
      monthAgo.setMonth(monthAgo.getMonth() - 1);
      const dateFrom = (args?.dateFrom as string) || monthAgo.toISOString().slice(0, 10);
      const dateTo = (args?.dateTo as string) || now.toISOString().slice(0, 10);
      return textResult(await kommoAPI.getSalesReport(dateFrom, dateTo));
    }

    case 'get_dashboard':
      return textResult(await kommoAPI.getDashboardData());

    case 'get_contacts': {
      const limit = (args?.limit as number) || 250;
      const page = (args?.page as number) || 1;
      return textResult(await kommoAPI.getContacts({ limit, page }));
    }

    case 'get_companies': {
      const limit = (args?.limit as number) || 250;
      const page = (args?.page as number) || 1;
      return textResult(await kommoAPI.getCompanies({ limit, page }));
    }

    case 'get_tasks': {
      const limit = (args?.limit as number) || 250;
      const page = (args?.page as number) || 1;
      return textResult(await kommoAPI.getTasks({ limit, page }));
    }

    case 'create_task': {
      const text = args?.text as string;
      const entityId = args?.entity_id as number;
      const entityType = args?.entity_type as string;
      const completeTill = args?.complete_till as number;
      if (
        !text ||
        typeof entityId !== 'number' ||
        !entityType ||
        typeof completeTill !== 'number'
      ) {
        return errorResult('Requer text, entity_id, entity_type e complete_till.');
      }
      return textResult(
        await kommoAPI.createTask({
          text,
          entity_id: entityId,
          entity_type: entityType,
          complete_till: completeTill,
          ...(args?.responsible_user_id
            ? { responsible_user_id: args.responsible_user_id as number }
            : {}),
        }),
      );
    }

    case 'get_custom_fields': {
      const entityType = args?.entity_type;
      if (!isEntityType(entityType)) {
        return errorResult('Requer entity_type (leads|contacts|companies).');
      }
      return textResult(
        await kommoAPI.getCustomFields(entityType, {
          limit: (args?.limit as number) || 250,
          page: (args?.page as number) || 1,
        }),
      );
    }

    case 'get_custom_field_values': {
      const entityType = args?.entity_type;
      const entityId = args?.entity_id as number;
      if (!isEntityType(entityType) || typeof entityId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e entity_id (número).');
      }
      return textResult(await kommoAPI.getCustomFieldValues(entityType, entityId));
    }

    case 'update_custom_fields': {
      const entityType = args?.entity_type;
      const entityId = args?.entity_id as number;
      const fields = args?.fields as CustomFieldInput[] | undefined;
      if (!isEntityType(entityType) || typeof entityId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e entity_id (número).');
      }
      if (!Array.isArray(fields) || fields.length === 0) {
        return errorResult('Requer fields com ao menos um campo.');
      }
      return textResult(await kommoAPI.updateCustomFields(entityType, entityId, fields));
    }

    case 'get_events':
      return textResult(
        await kommoAPI.getEvents({
          limit: (args?.limit as number) || 100,
          page: (args?.page as number) || 1,
          entityType: args?.entity_type as EventEntityType | undefined,
          entityId: args?.entity_id as number | undefined,
          types: args?.types as string[] | undefined,
          createdBy: args?.created_by as number | undefined,
          createdFrom: args?.created_from as string | undefined,
          createdTo: args?.created_to as string | undefined,
          orderDirection: args?.order_dir as SortDirection | undefined,
        }),
      );

    case 'get_event_types':
      return textResult(await kommoAPI.getEventTypes());

    case 'get_unsorted':
      return textResult(
        await kommoAPI.getUnsorted({
          limit: (args?.limit as number) || 250,
          page: (args?.page as number) || 1,
          category: args?.category as UnsortedListOptions['category'],
          pipelineId: args?.pipeline_id as number | undefined,
          uid: args?.uid as string | undefined,
          orderBy: args?.order_by as UnsortedListOptions['orderBy'],
          orderDirection: args?.order_dir as SortDirection | undefined,
        }),
      );

    case 'get_unsorted_summary':
      return textResult(await kommoAPI.getUnsortedSummary());

    case 'get_webhooks':
      return textResult(await kommoAPI.getWebhooks(args?.destination as string | undefined));

    case 'get_bots':
      return textResult(await kommoAPI.getBots());

    case 'get_tags': {
      const entityType = args?.entity_type;
      if (!isEntityType(entityType)) {
        return errorResult('Requer entity_type (leads|contacts|companies).');
      }
      return textResult(
        await kommoAPI.getTags(entityType, {
          limit: (args?.limit as number) || 250,
          page: (args?.page as number) || 1,
        }),
      );
    }

    case 'get_entity_tags': {
      const entityType = args?.entity_type;
      const entityId = args?.entity_id as number;
      if (!isEntityType(entityType) || typeof entityId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e entity_id (número).');
      }
      return textResult(await kommoAPI.getEntityTags(entityType, entityId));
    }

    case 'add_tags':
    case 'remove_tags': {
      const entityType = args?.entity_type;
      const entityId = args?.entity_id as number;
      const tags = args?.tags as TagInput[] | undefined;
      if (!isEntityType(entityType) || typeof entityId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e entity_id (número).');
      }
      if (!Array.isArray(tags) || tags.length === 0) {
        return errorResult('Requer tags com ao menos um item.');
      }
      return textResult(
        name === 'add_tags'
          ? await kommoAPI.addEntityTags(entityType, entityId, tags)
          : await kommoAPI.removeEntityTags(entityType, entityId, tags),
      );
    }

    case 'get_users':
      return textResult(await kommoAPI.getUsers());

    case 'get_loss_reasons':
      return textResult(await kommoAPI.getLossReasons());

    case 'get_loss_reason': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      return textResult(await kommoAPI.getLossReason(id));
    }

    case 'get_notes': {
      const entityType = args?.entity_type;
      const entityId = args?.entity_id as number;
      if (!isEntityType(entityType) || typeof entityId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e entity_id (número).');
      }
      const limit = (args?.limit as number) || 250;
      const page = (args?.page as number) || 1;
      return textResult(await kommoAPI.getNotes(entityType, entityId, { limit, page }));
    }

    case 'add_note': {
      const entityType = args?.entity_type;
      const entityId = args?.entity_id as number;
      const text = args?.text as string;
      if (!isEntityType(entityType) || typeof entityId !== 'number' || !text) {
        return errorResult('Requer entity_type, entity_id e text.');
      }
      const noteType = (args?.note_type as string) || 'common';
      return textResult(
        await kommoAPI.createNote(entityType, entityId, {
          note_type: noteType,
          params: { text },
        }),
      );
    }

    case 'pin_note': {
      const entityType = args?.entity_type;
      const noteId = args?.note_id as number;
      if (!isEntityType(entityType) || typeof noteId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e note_id (número).');
      }
      return textResult(await kommoAPI.pinNote(entityType, noteId));
    }

    case 'unpin_note': {
      const entityType = args?.entity_type;
      const noteId = args?.note_id as number;
      if (!isEntityType(entityType) || typeof noteId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e note_id (número).');
      }
      return textResult(await kommoAPI.unpinNote(entityType, noteId));
    }

    case 'run_salesbot': {
      const botId = args?.bot_id as number;
      const entityId = args?.entity_id as number;
      const entityType = args?.entity_type;
      if (typeof botId !== 'number' || typeof entityId !== 'number' || entityType !== 'leads') {
        return errorResult('Requer bot_id, entity_id (números) e entity_type="leads".');
      }
      return textResult(await kommoAPI.runSalesbot(botId, entityId, entityType));
    }

    case 'stop_salesbot': {
      const botId = args?.bot_id as number;
      const entityId = args?.entity_id as number;
      const entityType = args?.entity_type;
      if (typeof botId !== 'number' || typeof entityId !== 'number' || entityType !== 'leads') {
        return errorResult('Requer bot_id, entity_id (números) e entity_type="leads".');
      }
      return textResult(await kommoAPI.stopSalesbot(botId, entityId, entityType));
    }

    case 'ask_kommo':
      return handleAskKommo(kommoAPI, (args?.question as string) || '');

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
