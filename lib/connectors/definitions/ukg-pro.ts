import type { ConnectorDefinition } from '../registry'

function ukgHost(value: unknown): string {
  const host = String(value ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
  return host || 'service4.ultipro.com'
}

export const ukgProConnector: ConnectorDefinition = {
  key: 'ukg_pro',
  name: 'UKG Pro',
  description: 'HR, payroll, time management, compensation, and benefits data from UKG Pro (formerly UltiPro) REST APIs',
  category: 'productivity',
  icon: 'UserCircle',
  color: '#005151',
  docsUrl: 'https://developer.ukg.com/',
  recommendedPermissions: {
    title: 'UKG Pro web service account',
    items: ['A Service Account (Web Service Account) with only the REST web services you need (Employee Person Details, Employment Details, Compensation, Pay Statements, Time Management …)', 'The Customer API Key from System Configuration → Security → Web Services'],
    note: 'Not supported here: the SOAP BI Data Service (run BI reports through UKG report scheduling or a custom REST report instead).',
  },
  fields: [
    {
      key: 'service_host',
      label: 'Service Host',
      type: 'text',
      placeholder: 'service4.ultipro.com',
      required: true,
      helpText: 'Your UKG Pro service host (varies by data center, e.g. service4.ultipro.com or service5.ultipro.com)',
    },
    {
      key: 'customer_api_key',
      label: 'Customer API Key',
      type: 'text',
      placeholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
      required: true,
      helpText: 'Your organization\'s Customer API Key (GUID) from UKG Pro',
    },
  ],
  credentialFields: [
    {
      key: 'username',
      label: 'API Username',
      type: 'text',
      required: true,
      helpText: 'Service account username configured for API access',
    },
    {
      key: 'password',
      label: 'API Password',
      type: 'password',
      required: true,
      helpText: 'Service account password',
    },
  ],
  referenceTemplates: [
    // ─── Employees ───
    {
      key: 'get_employee',
      risk: 'read',
      name: 'Get Employee',
      description: 'Retrieve a single employee record by employee ID or company/employee number',
      method: 'GET',
      pathTemplate: '/personnel/v1/employee-details/{{employee_id}}',
      inputs: [
        { name: 'employee_id', type: 'string', required: true, description: 'Employee ID (GUID) or company-employee number' },
      ],
      outputs: [
        { name: 'employeeId', type: 'string' },
        { name: 'firstName', type: 'string' },
        { name: 'lastName', type: 'string' },
        { name: 'emailAddress', type: 'string' },
      ],
    },
    {
      key: 'employee_changes',
      risk: 'read',
      name: 'Get Employee Changes',
      description: 'Retrieve employee records that have changed since a given date (delta sync)',
      method: 'GET',
      pathTemplate: '/personnel/v1/employee-changes?startDate={{start_date}}&endDate={{end_date}}&page={{page}}&per_page={{per_page}}',
      inputs: [
        { name: 'start_date', type: 'string', required: true, description: 'Start date (YYYY-MM-DD)' },
        { name: 'end_date', type: 'string', required: false, description: 'End date (YYYY-MM-DD, defaults to today)' },
        { name: 'page', type: 'number', required: false, description: 'Page number', defaultValue: '1' },
        { name: 'per_page', type: 'number', required: false, description: 'Results per page', defaultValue: '100' },
      ],
      outputs: [
        { name: 'employees', type: 'array' },
        { name: 'totalCount', type: 'number' },
      ],
    },
    {
      key: 'search_employees',
      risk: 'read',
      name: 'Search Employees',
      description: 'Search for employees by name, email, department, or other criteria',
      method: 'GET',
      pathTemplate: '/personnel/v1/employee-details?{{query_params}}',
      inputs: [
        { name: 'query_params', type: 'string', required: true, description: 'Query string params (e.g. lastName=Smith&status=A for active employees)' },
      ],
      outputs: [
        { name: 'employees', type: 'array' },
        { name: 'totalCount', type: 'number' },
      ],
    },
    // ─── Employment Details ───
    {
      key: 'employment_details',
      risk: 'read',
      name: 'Get Employment Details',
      description: 'Retrieve job, position, department, and supervisor info for an employee',
      method: 'GET',
      pathTemplate: '/personnel/v1/employment-details/{{employee_id}}',
      inputs: [
        { name: 'employee_id', type: 'string', required: true, description: 'Employee ID' },
      ],
      outputs: [
        { name: 'jobTitle', type: 'string' },
        { name: 'department', type: 'string' },
        { name: 'supervisorId', type: 'string' },
        { name: 'hireDate', type: 'string' },
        { name: 'status', type: 'string' },
      ],
    },
    // ─── Compensation ───
    {
      key: 'compensation_details',
      risk: 'read',
      name: 'Get Compensation Details',
      description: 'Retrieve pay rate, salary, and compensation data for an employee',
      method: 'GET',
      pathTemplate: '/personnel/v1/compensation-details/{{employee_id}}',
      inputs: [
        { name: 'employee_id', type: 'string', required: true, description: 'Employee ID' },
      ],
      outputs: [
        { name: 'payRate', type: 'number' },
        { name: 'annualSalary', type: 'number' },
        { name: 'payFrequency', type: 'string' },
        { name: 'effectiveDate', type: 'string' },
      ],
    },
    // ─── Benefits ───
    {
      key: 'benefit_details',
      risk: 'read',
      name: 'Get Benefit Details',
      description: 'Retrieve benefit elections and plan information for an employee',
      method: 'GET',
      pathTemplate: '/personnel/v1/benefit-details/{{employee_id}}',
      inputs: [
        { name: 'employee_id', type: 'string', required: true, description: 'Employee ID' },
      ],
      outputs: [
        { name: 'benefits', type: 'array' },
      ],
    },
    // ─── Org Structure ───
    {
      key: 'org_levels',
      risk: 'read',
      name: 'Get Org Levels',
      description: 'Retrieve organizational hierarchy and level codes',
      method: 'GET',
      pathTemplate: '/personnel/v1/org-levels',
      inputs: [],
      outputs: [
        { name: 'orgLevels', type: 'array' },
      ],
    },
    // ─── Pay Statements ───
    {
      key: 'pay_statements',
      risk: 'read',
      name: 'Get Pay Statements',
      description: 'Retrieve pay statement / pay stub data for an employee',
      method: 'GET',
      pathTemplate: '/personnel/v1/pay-statements?employeeId={{employee_id}}&year={{year}}&page={{page}}&per_page={{per_page}}',
      inputs: [
        { name: 'employee_id', type: 'string', required: true, description: 'Employee ID' },
        { name: 'year', type: 'string', required: false, description: 'Year filter (e.g. 2026)' },
        { name: 'page', type: 'number', required: false, description: 'Page number', defaultValue: '1' },
        { name: 'per_page', type: 'number', required: false, description: 'Results per page', defaultValue: '20' },
      ],
      outputs: [
        { name: 'payStatements', type: 'array' },
        { name: 'totalCount', type: 'number' },
      ],
    },
    // ─── Time Management ───
    {
      key: 'timesheets',
      risk: 'read',
      name: 'Get Timesheets',
      description: 'Retrieve timesheet data for employees within a date range',
      method: 'GET',
      pathTemplate: '/time-management/v1/timesheets?startDate={{start_date}}&endDate={{end_date}}&employeeId={{employee_id}}&page={{page}}&per_page={{per_page}}',
      inputs: [
        { name: 'start_date', type: 'string', required: true, description: 'Start date (YYYY-MM-DD)' },
        { name: 'end_date', type: 'string', required: true, description: 'End date (YYYY-MM-DD)' },
        { name: 'employee_id', type: 'string', required: false, description: 'Filter by employee ID (empty = all employees)' },
        { name: 'page', type: 'number', required: false, description: 'Page number', defaultValue: '1' },
        { name: 'per_page', type: 'number', required: false, description: 'Results per page', defaultValue: '100' },
      ],
      outputs: [
        { name: 'timesheets', type: 'array' },
        { name: 'totalCount', type: 'number' },
      ],
    },
    {
      key: 'time_off_requests',
      risk: 'read',
      name: 'Get Time Off Requests',
      description: 'Retrieve time-off / leave requests for employees',
      method: 'GET',
      pathTemplate: '/time-management/v1/time-off-requests?startDate={{start_date}}&endDate={{end_date}}&employeeId={{employee_id}}&status={{status}}',
      inputs: [
        { name: 'start_date', type: 'string', required: true, description: 'Start date (YYYY-MM-DD)' },
        { name: 'end_date', type: 'string', required: true, description: 'End date (YYYY-MM-DD)' },
        { name: 'employee_id', type: 'string', required: false, description: 'Filter by employee ID' },
        { name: 'status', type: 'string', required: false, description: 'Filter by status (Pending, Approved, Denied)' },
      ],
      outputs: [
        { name: 'requests', type: 'array' },
        { name: 'totalCount', type: 'number' },
      ],
    },
    // ─── Raw Request ───
    {
      key: 'raw_request',
      risk: 'destructive',
      name: 'Raw API Request',
      description: 'Send a custom request to any UKG Pro REST endpoint (path relative to the service host)',
      method: '{{method}}',
      pathTemplate: '{{path}}',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      bodyTemplate: '{{body}}',
      inputs: [
        { name: 'path', type: 'string', required: true, description: 'API path (e.g. /personnel/v1/employee-details)' },
        { name: 'method', type: 'string', required: false, description: 'HTTP method (GET, POST, PUT, DELETE)', defaultValue: 'GET', location: 'body' },
        { name: 'body', type: 'object', required: false, description: 'JSON request body for POST/PUT/PATCH' },
      ],
      outputs: [
        { name: 'status', type: 'number' },
        { name: 'body', type: 'string' },
      ],
    },
  ],
  buildIntegrationConfig: (config, credentials) => {
    const host = ukgHost(config.service_host)
    return {
      base_url: `https://${host}`,
      auth_type: 'basic',
      auth_config: {
        username: credentials.username,
        password: credentials.password,
        // attach-auth sends US-Customer-Api-Key from here (kept encrypted at rest).
        _executor: 'ukg_pro',
        customer_api_key: config.customer_api_key,
        service_host: host,
      },
    }
  },
  // Configs written before the key moved into auth_config carried it as a
  // plaintext static header too — drop the duplicate.
  upgradeIntegrationConfig: (stored) => {
    const headers = stored?.headers
    if (!headers || typeof headers !== 'object') return stored
    const key = Object.keys(headers).find((k) => k.toLowerCase() === 'us-customer-api-key')
    if (!key) return stored
    const authConfig = { ...(stored.auth_config ?? {}) }
    if (!authConfig.customer_api_key && headers[key]) authConfig.customer_api_key = headers[key]
    if (!authConfig._executor) authConfig._executor = 'ukg_pro'
    const { [key]: _drop, ...rest } = headers
    return { ...stored, auth_config: authConfig, headers: rest }
  },
}
